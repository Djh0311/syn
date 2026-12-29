import { readGatewayBillingPolicy } from "./paidBillingGate";
import path from "node:path";
import type { StoredApiKeySecretEntry } from "../infra/gateway/credentialBundleOwner";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  APIKEY_URGENCY_TIER_RANK,
  ApiKeyGroupPolicy,
  ApiKeyProviderPublic,
  ApiKeyUrgencyTier,
  isApiKeyModelEnabled,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import { maskApiKeyHint as maskKeyHint } from "../infra/gateway/apiKeyBundleHelpers";
import {
  buildPureLaborAutoCandidates,
  isPureLaborAutoModel,
  resolveOrderedPureLaborModels,
} from "./pureLaborCascade";
import {
  isBlockedWelfareProvider, isEligibleAutoPureLaborModel, isEligibleAutoPureLaborProvider,
  isExcludedWelfareProvider, type BillingPolicy,
  isFakeFreeSuperBalanceProvider,
} from "../shared/contracts/paidBillingPolicy";

export { isEligibleAutoPureLaborProvider, isFakeFreeSuperBalanceProvider };

const RESPONSES_UNSUPPORTED_TTL_MS = 30 * 60 * 1000;
const AUTH_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 60 * 1000;
const TRANSIENT_FAILURE_COOLDOWN_MS = 30 * 1000;

interface KeyCooldownRecord {
  untilMs: number;
  lastError?: string;
}

interface ResponsesUnsupportedRecord {
  baseUrl: string;
  untilMs: number;
}

const keyCooldownMap = new Map<string, KeyCooldownRecord>();
const responsesUnsupportedMap = new Map<string, ResponsesUnsupportedRecord>();

function scopePrefix(dataDir: string): string {
  return path.resolve(dataDir);
}

function keyCooldownSlot(dataDir: string, providerId: string, keyId: string): string {
  return `${scopePrefix(dataDir)}::${providerId.toLowerCase()}::${keyId}`;
}

function providerUnsupportedSlot(dataDir: string, providerId: string): string {
  return `${scopePrefix(dataDir)}::${providerId.toLowerCase()}`;
}

export function clearWelfarePoolRuntimeStateForTests(): void {
  keyCooldownMap.clear();
  responsesUnsupportedMap.clear();
}

export function isPureLaborProviderUsableForAutoPool(provider: ApiKeyProviderPublic, policy?: BillingPolicy): boolean {
  return isEligibleAutoPureLaborProvider(provider, policy);
}

export function hasUsablePureLaborPoolProvider(
  providers: readonly ApiKeyProviderPublic[], policy?: BillingPolicy,
): boolean {
  return providers.some(p => isPureLaborProviderUsableForAutoPool(p, policy));
}

export function isProviderMarkedResponsesUnsupported(
  dataDir: string,
  providerId: string,
  baseUrl: string,
  nowMs = Date.now(),
): boolean {
  const slot = providerUnsupportedSlot(dataDir, providerId);
  const rec = responsesUnsupportedMap.get(slot);
  if (!rec) return false;
  if (rec.baseUrl !== baseUrl.trim() || rec.untilMs <= nowMs) {
    responsesUnsupportedMap.delete(slot);
    return false;
  }
  return true;
}

export function getApiKeyCooldownUntilMs(
  dataDir: string,
  providerId: string,
  keyId: string,
  nowMs = Date.now(),
): number | null {
  const slot = keyCooldownSlot(dataDir, providerId, keyId);
  const rec = keyCooldownMap.get(slot);
  if (!rec) return null;
  if (rec.untilMs <= nowMs) {
    keyCooldownMap.delete(slot);
    return null;
  }
  return rec.untilMs;
}

export function isRetryableApiKeyFailureStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 405 ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500
  );
}

export function isModelLevelNotFoundFailure(
  status: number | undefined,
  opts?: { upstreamCode?: string | number; errorText?: string; rawBody?: string },
): boolean {
  if (status !== 404) return false;
  const codeStr = String(opts?.upstreamCode ?? "").trim().toLowerCase();
  if (
    codeStr === "model_not_found" ||
    /\b(?:model[_-]?not[_-]?found|no[_-]?available[_-]?(?:channel|model|distributor|provider)|channel[_-]?not[_-]?found)\b/i.test(
      codeStr,
    )
  ) {
    return true;
  }
  const combined = `${opts?.errorText ?? ""}\n${opts?.rawBody ?? ""}`.trim();
  if (!combined) return false;
  return (
    /\bmodel\b[\s\S]{0,100}\b(?:not\s+found|does\s+not\s+exist|doesn['’]?t\s+exist|not\s+supported|unavailable|unknown|invalid)\b/i.test(
      combined,
    ) ||
    /\b(?:does\s+not\s+exist|doesn['’]?t\s+exist)\b[\s\S]{0,100}\bmodel\b/i.test(combined) ||
    /\bno\s+available\s+(?:channel|channels|distributor|model|provider)s?\b/i.test(combined) ||
    /(?:模型|当前分组|该模型)(?:[\s\S]{0,40})(?:不存在|无可用渠道|未配置|不可用|不支持)|(?:无可用渠道|没有可用渠道)/i.test(
      combined,
    )
  );
}

export function isResponsesEndpointUnsupportedFailure(
  status: number | undefined,
  opts?: { upstreamCode?: string | number; errorText?: string; rawBody?: string },
): boolean {
  if (status === 405) return true;
  if (status !== 404) return false;
  if (isModelLevelNotFoundFailure(status, opts)) return false;
  const codeStr = String(opts?.upstreamCode ?? "").trim().toLowerCase();
  if (
    codeStr === "unsupported_endpoint" ||
    codeStr === "unknown_url" ||
    codeStr === "invalid_url" ||
    codeStr === "route_not_found"
  ) {
    return true;
  }
  const errTrimmed = (opts?.errorText ?? "").trim();
  const rawTrimmed = (opts?.rawBody ?? "").trim();
  const combined = `${errTrimmed}\n${rawTrimmed}`.trim();
  if (!combined) return false;
  return (
    /cannot\s+post\b/i.test(combined) ||
    /invalid\s+url\b/i.test(combined) ||
    /404\s+page\s+not\s+found/i.test(combined) ||
    /\b(?:route|endpoint|path|url)\b[\s\S]{0,60}\b(?:not\s+found|unsupported|invalid|does\s+not\s+exist)\b/i.test(
      combined,
    ) ||
    /<(?:!doctype\s+html|html|head|body|title)\b/i.test(combined) ||
    /^(?:404\s+)?not\s+found\.?$/i.test(errTrimmed) ||
    /^(?:404\s+)?not\s+found\.?$/i.test(rawTrimmed) ||
    /^\{\s*"(?:detail|message|error)"\s*:\s*"(?:404\s+)?not\s+found\.?"\s*\}$/i.test(rawTrimmed)
  );
}

export function recordApiKeyCandidateFailure(params: {
  dataDir: string;
  providerId: string;
  baseUrl: string;
  keyId: string;
  protocol: LennyProtocolKind;
  status?: number;
  retryAfterMs?: number;
  upstreamCode?: string | number;
  errorText?: string;
  rawBody?: string;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const diag = {
    upstreamCode: params.upstreamCode,
    errorText: params.errorText,
    rawBody: params.rawBody,
  };
  if (isModelLevelNotFoundFailure(params.status, diag)) {
    return;
  }
  if (
    params.protocol === "openai-responses" &&
    isResponsesEndpointUnsupportedFailure(params.status, diag)
  ) {
    responsesUnsupportedMap.set(providerUnsupportedSlot(params.dataDir, params.providerId), {
      baseUrl: params.baseUrl.trim(),
      untilMs: nowMs + RESPONSES_UNSUPPORTED_TTL_MS,
    });
    return;
  }

  let durationMs = TRANSIENT_FAILURE_COOLDOWN_MS;
  if (params.status === 429) {
    durationMs =
      typeof params.retryAfterMs === "number" && params.retryAfterMs > 0
        ? Math.min(params.retryAfterMs, 15 * 60 * 1000)
        : RATE_LIMIT_DEFAULT_COOLDOWN_MS;
  } else if (params.status === 401 || params.status === 402 || params.status === 403) {
    durationMs = AUTH_FAILURE_COOLDOWN_MS;
  }

  keyCooldownMap.set(keyCooldownSlot(params.dataDir, params.providerId, params.keyId), {
    untilMs: nowMs + durationMs,
    ...(params.errorText ? { lastError: params.errorText.slice(0, 200) } : {}),
  });
}

export function recordApiKeyCandidateSuccess(params: {
  dataDir: string;
  providerId: string;
  keyId: string;
}): void {
  keyCooldownMap.delete(keyCooldownSlot(params.dataDir, params.providerId, params.keyId));
}

export interface ApiKeyExecutionCandidate {
  provider: ApiKeyProviderPublic;
  keyId: string;
  keyLabel?: string;
  keyHint: string;
  apiKey: string | undefined;
  upstreamModelId: string;
  urgencyTier: ApiKeyUrgencyTier;
  urgencyRank: number;
  isPoolFailover: boolean;
  cascadeRank?: number;
  cascadeModelId?: string;
  targetEffort?: string;
}

export type ApiKeyExecutionPlan =
  | {
      ok: false;
      httpStatus: number;
      code: string;
      message: string;
      isPureLaborTarget: boolean;
    }
  | {
      ok: true;
      isPureLaborTarget: boolean;
      isVirtualPoolRequest: boolean;
      hasPoolFailover: boolean;
      isAutoCascade?: boolean;
      orderedModels?: string[];
      candidates: ApiKeyExecutionCandidate[];
    };

function findConfiguredModel(provider: ApiKeyProviderPublic, wantedModelId: string) {
  return (
    provider.models.find((m) => m.id === wantedModelId) ??
    provider.models.find((m) => m.id.toLowerCase() === wantedModelId.toLowerCase())
  );
}

function resolvePoolUpstreamModelId(
  dataDir: string,
  provider: ApiKeyProviderPublic,
  wantedModelId: string,
  protocol: LennyProtocolKind,
  billingPolicy: BillingPolicy,
  nowMs: number,
): string | null {
  if (!provider.enabled) return null;
  if (!provider.autoRotate || isExcludedWelfareProvider(provider, billingPolicy)) return null;
  if (
    protocol === "openai-responses" &&
    (provider.skipReason === "responses_unsupported" ||
      isProviderMarkedResponsesUnsupported(dataDir, provider.providerId, provider.baseUrl, nowMs))
  ) {
    return null;
  }
  const matched = findConfiguredModel(provider, wantedModelId);
  if (matched) {
    return isApiKeyModelEnabled(matched) ? matched.id : null;
  }
  return provider.models.length === 0 ? wantedModelId : null;
}

function collectProviderCandidates(params: {
  dataDir: string;
  provider: ApiKeyProviderPublic;
  secrets: readonly StoredApiKeySecretEntry[];
  upstreamModelId: string;
  protocol: LennyProtocolKind;
  isPoolFailover: boolean;
  nowMs: number;
}): {
  ready: Array<ApiKeyExecutionCandidate & { order: number }>;
  cooled: Array<ApiKeyExecutionCandidate & { cooldownUntilMs: number; order: number }>;
} {
  const { dataDir, provider, secrets, upstreamModelId, protocol, isPoolFailover, nowMs } = params;
  const ready: Array<ApiKeyExecutionCandidate & { order: number }> = [];
  const cooled: Array<ApiKeyExecutionCandidate & { cooldownUntilMs: number; order: number }> = [];

  if (secrets.length === 0 && !provider.hasApiKey) {
    const tier: ApiKeyUrgencyTier = provider.urgencyTier ?? "long_term";
    const cand: ApiKeyExecutionCandidate = {
      provider,
      keyId: "keyless",
      keyHint: "",
      apiKey: undefined,
      upstreamModelId,
      urgencyTier: tier,
      urgencyRank: APIKEY_URGENCY_TIER_RANK[tier],
      isPoolFailover,
    };
    const cd = getApiKeyCooldownUntilMs(dataDir, provider.providerId, "keyless", nowMs);
    if (cd !== null) cooled.push({ ...cand, cooldownUntilMs: cd, order: 0 });
    else ready.push({ ...cand, order: 0 });
    return { ready, cooled };
  }

  const secretById = new Map(secrets.map((s) => [s.id, s.apiKey]));
  const usedIds = new Set<string>();
  const rawEntries: Array<{
    id: string;
    apiKey: string;
    label?: string;
    enabled: boolean;
    urgencyTier: ApiKeyUrgencyTier;
    skipReason?: string;
  }> = [];

  if (provider.keys?.length) {
    for (const pub of provider.keys) {
      const secretVal =
        secretById.get(pub.id) ??
        (provider.keys.length === 1 && secrets.length === 1 ? secrets[0].apiKey : undefined);
      if (!secretVal) continue;
      usedIds.add(pub.id);
      rawEntries.push({
        id: pub.id,
        apiKey: secretVal,
        label: pub.label,
        enabled: pub.enabled !== false,
        urgencyTier: pub.urgencyTier ?? provider.urgencyTier ?? "long_term",
        skipReason: pub.skipReason,
      });
    }
  }

  for (const s of secrets) {
    if (usedIds.has(s.id)) continue;
    if (provider.keys?.length === 1 && secrets.length === 1 && rawEntries.length === 1) continue;
    rawEntries.push({
      id: s.id,
      apiKey: s.apiKey,
      enabled: true,
      urgencyTier: provider.urgencyTier ?? "long_term",
    });
  }

  rawEntries.forEach((entry, idx) => {
    if (!entry.enabled) return;
    if (entry.skipReason === "manual_disabled" || entry.skipReason === "fake_free_super_balance") return;
    if (protocol === "openai-responses" && entry.skipReason === "responses_unsupported") return;
    const cand: ApiKeyExecutionCandidate = {
      provider,
      keyId: entry.id,
      ...(entry.label ? { keyLabel: entry.label } : {}),
      keyHint: maskKeyHint(entry.apiKey),
      apiKey: entry.apiKey,
      upstreamModelId,
      urgencyTier: entry.urgencyTier,
      urgencyRank: APIKEY_URGENCY_TIER_RANK[entry.urgencyTier],
      isPoolFailover,
    };
    const cd = getApiKeyCooldownUntilMs(dataDir, provider.providerId, entry.id, nowMs);
    if (cd !== null) cooled.push({ ...cand, cooldownUntilMs: cd, order: idx });
    else ready.push({ ...cand, order: idx });
  });

  ready.sort((a, b) => a.urgencyRank - b.urgencyRank || a.order - b.order);
  cooled.sort((a, b) => a.cooldownUntilMs - b.cooldownUntilMs || a.urgencyRank - b.urgencyRank || a.order - b.order);
  return { ready, cooled };
}

function stripOrder<T extends ApiKeyExecutionCandidate>(list: readonly T[]): ApiKeyExecutionCandidate[] {
  return list.map(({
    provider,
    keyId,
    keyLabel,
    keyHint,
    apiKey,
    upstreamModelId,
    urgencyTier,
    urgencyRank,
    isPoolFailover,
    cascadeRank,
    cascadeModelId,
    targetEffort,
  }) => ({
    provider,
    keyId,
    ...(keyLabel ? { keyLabel } : {}),
    keyHint,
    apiKey,
    upstreamModelId,
    urgencyTier,
    urgencyRank,
    isPoolFailover,
    ...(cascadeRank !== undefined ? { cascadeRank } : {}),
    ...(cascadeModelId ? { cascadeModelId } : {}),
    ...(targetEffort ? { targetEffort } : {}),
  }));
}

function selectPrimaryCandidatesWithPreferredKey(
  collected: {
    ready: readonly ApiKeyExecutionCandidate[];
    cooled: readonly ApiKeyExecutionCandidate[];
  },
  preferredKeyId?: string,
  includeOnlyReadyFallback = false,
): ApiKeyExecutionCandidate[] {
  const ready = stripOrder(collected.ready);
  const cooled = stripOrder(collected.cooled);
  const wanted = preferredKeyId?.trim();
  if (!wanted) {
    return includeOnlyReadyFallback ? ready : ready.length > 0 ? ready : cooled.slice(0, 1);
  }
  const readyIdx = ready.findIndex((c) => c.keyId === wanted);
  if (readyIdx >= 0) {
    return [ready[readyIdx], ...ready.slice(0, readyIdx), ...ready.slice(readyIdx + 1)];
  }
  const cooledHit = cooled.find((c) => c.keyId === wanted);
  if (cooledHit) {
    return [cooledHit, ...ready];
  }
  return includeOnlyReadyFallback ? ready : ready.length > 0 ? ready : cooled.slice(0, 1);
}

export function resolveApiKeyExecutionPlan(params: {
  dataDir: string;
  parsedModel: { providerId: string; modelId: string };
  protocol: LennyProtocolKind;
  providers: readonly ApiKeyProviderPublic[];
  secretEntriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>;
  groupPolicies?: Readonly<Record<string, ApiKeyGroupPolicy>>;
  explicitPaidConsent?: boolean;
  preferredKeyId?: string;
  nowMs?: number;
}): ApiKeyExecutionPlan {
  const { dataDir, parsedModel, protocol, providers, secretEntriesByProvider, groupPolicies, preferredKeyId } = params;
  const nowMs = params.nowMs ?? Date.now();

  const billingPolicy = readGatewayBillingPolicy(dataDir);
  const collectPureLaborModelReady = (
    wantedModelId: string,
    extra?: { cascadeRank?: number; cascadeModelId?: string; targetEffort?: string },
  ): ApiKeyExecutionCandidate[] => {
    const poolReady: Array<ApiKeyExecutionCandidate & { globalOrder: number }> = [];
    let seq = 0;
    for (const p of providers) {
      if (p.group !== "pure_labor") continue;
      const upstreamModelId = resolvePoolUpstreamModelId(dataDir, p, wantedModelId, protocol, billingPolicy, nowMs);
      if (!upstreamModelId) continue;
      const { ready } = collectProviderCandidates({
        dataDir,
        provider: p,
        secrets: secretEntriesByProvider[p.providerId] ?? [],
        upstreamModelId,
        protocol,
        isPoolFailover: true,
        nowMs,
      });
      for (const item of ready) {
        poolReady.push({
          ...item,
          ...(extra?.cascadeRank !== undefined ? { cascadeRank: extra.cascadeRank } : {}),
          ...(extra?.cascadeModelId ? { cascadeModelId: extra.cascadeModelId } : {}),
          ...(extra?.targetEffort ? { targetEffort: extra.targetEffort } : {}),
          globalOrder: seq++,
        });
      }
    }
    poolReady.sort((a, b) => a.urgencyRank - b.urgencyRank || a.globalOrder - b.globalOrder);
    return stripOrder(poolReady);
  };

  if (parsedModel.providerId === PURE_LABOR_POOL_PROVIDER_ID) {
    if (isPureLaborAutoModel(parsedModel)) {
      const purePolicy = groupPolicies?.pure_labor;
      const orderedModels = resolveOrderedPureLaborModels({
        providers, dataDir,
        policy: purePolicy,
        isProviderEligible: p => isEligibleAutoPureLaborProvider(p, billingPolicy, params.explicitPaidConsent),
        isModelEligible: (p, m) => isEligibleAutoPureLaborModel(p, m, billingPolicy, params.explicitPaidConsent),
      });
      const built = buildPureLaborAutoCandidates({
        orderedModels,
        cascadeEnabled: purePolicy?.cascadeEnabled,
        collectForModel: (entry) =>
          collectPureLaborModelReady(entry.modelId, {
            cascadeRank: entry.cascadeRank,
            cascadeModelId: entry.modelId,
            targetEffort: entry.effort,
          }),
      });
      return {
        ok: true,
        isPureLaborTarget: true,
        isVirtualPoolRequest: true,
        hasPoolFailover: true,
        isAutoCascade: true,
        orderedModels: built.orderedModelIds,
        candidates: built.candidates,
      };
    }

    return {
      ok: true,
      isPureLaborTarget: true,
      isVirtualPoolRequest: true,
      hasPoolFailover: true,
      candidates: collectPureLaborModelReady(parsedModel.modelId),
    };
  }

  const target = providers.find((p) => p.providerId === parsedModel.providerId);
  if (!target) {
    return {
      ok: false,
      httpStatus: 404,
      code: "model_not_found",
      message: `未找到 API Key 渠道: ${parsedModel.providerId}`,
      isPureLaborTarget: false,
    };
  }

  if (isBlockedWelfareProvider(target, billingPolicy)) {
    return {
      ok: false, httpStatus: 403, code: "blocked_host", isPureLaborTarget: target.group === "pure_labor",
      message: "所选渠道已被 blockedWelfareHosts 禁止访问",
    };
  }

  if (target.group === "pure_labor") {
    const allowFallback = Boolean(target.autoRotate);
    const configuredModel = findConfiguredModel(target, parsedModel.modelId);
    if (!allowFallback) {
      if (!target.enabled) {
        return {
          ok: false,
          httpStatus: 503,
          code: "pure_labor_exhausted",
          message: `API Key 渠道「${target.displayName}」已停用，且未开启跨站轮换`,
          isPureLaborTarget: true,
        };
      }
      if (isExcludedWelfareProvider(target, billingPolicy)) {
        return {
          ok: false,
          httpStatus: 503,
          code: "pure_labor_exhausted",
          message: `API Key 渠道「${target.displayName}」已被标记跳过（${target.skipReason ?? "黑名单或假免费规则"}）`,
          isPureLaborTarget: true,
        };
      }
      if (configuredModel && !isApiKeyModelEnabled(configuredModel)) {
        return {
          ok: false,
          httpStatus: 403,
          code: "model_disabled",
          message: `模型「${configuredModel.displayName?.trim() || parsedModel.modelId}」已在 API Key 渠道「${target.displayName}」中停用`,
          isPureLaborTarget: true,
        };
      }
    }

    const primaryEligible =
      target.enabled &&
      !isExcludedWelfareProvider(target, billingPolicy) &&
      !(
        protocol === "openai-responses" &&
        (target.skipReason === "responses_unsupported" ||
          isProviderMarkedResponsesUnsupported(dataDir, target.providerId, target.baseUrl, nowMs))
      ) &&
      (!configuredModel || isApiKeyModelEnabled(configuredModel));

    const primaryCollected = primaryEligible
      ? collectProviderCandidates({
          dataDir,
          provider: target,
          secrets: secretEntriesByProvider[target.providerId] ?? [],
          upstreamModelId: configuredModel?.id ?? parsedModel.modelId,
          protocol,
          isPoolFailover: false,
          nowMs,
        })
      : { ready: [], cooled: [] };

    if (!allowFallback) {
      const chosen = selectPrimaryCandidatesWithPreferredKey(primaryCollected, preferredKeyId);
      if (!chosen.length) {
        return {
          ok: false,
          httpStatus: 503,
          code: "pure_labor_exhausted",
          message: `API Key 渠道「${target.displayName}」当前无可用密钥`,
          isPureLaborTarget: true,
        };
      }
      return {
        ok: true,
        isPureLaborTarget: true,
        isVirtualPoolRequest: false,
        hasPoolFailover: false,
        candidates: chosen,
      };
    }

    const otherPoolReady: Array<ApiKeyExecutionCandidate & { globalOrder: number }> = [];
    let seq = 0;
    for (const other of providers) {
      if (other.providerId === target.providerId || other.group !== "pure_labor") continue;
      const upstreamModelId = resolvePoolUpstreamModelId(dataDir, other, parsedModel.modelId, protocol, billingPolicy, nowMs);
      if (!upstreamModelId) continue;
      const { ready } = collectProviderCandidates({
        dataDir,
        provider: other,
        secrets: secretEntriesByProvider[other.providerId] ?? [],
        upstreamModelId,
        protocol,
        isPoolFailover: true,
        nowMs,
      });
      for (const item of ready) {
        otherPoolReady.push({ ...item, globalOrder: seq++ });
      }
    }
    otherPoolReady.sort((a, b) => a.urgencyRank - b.urgencyRank || a.globalOrder - b.globalOrder);

    return {
      ok: true,
      isPureLaborTarget: true,
      isVirtualPoolRequest: false,
      hasPoolFailover: true,
      candidates: [
        ...selectPrimaryCandidatesWithPreferredKey(primaryCollected, preferredKeyId, true),
        ...stripOrder(otherPoolReady),
      ],
    };
  }

  // Standard channel: strictly isolated to the specified provider
  if (!target.enabled) {
    return {
      ok: false,
      httpStatus: 503,
      code: "no_candidates",
      message: `API Key 渠道「${target.displayName}」已停用，已禁止跨渠道切号`,
      isPureLaborTarget: false,
    };
  }
  const configuredModel = findConfiguredModel(target, parsedModel.modelId);
  if (configuredModel && !isApiKeyModelEnabled(configuredModel)) {
    return {
      ok: false,
      httpStatus: 403,
      code: "model_disabled",
      message: `模型「${configuredModel.displayName?.trim() || parsedModel.modelId}」已在 API Key 渠道「${target.displayName}」中停用`,
      isPureLaborTarget: false,
    };
  }
  const collected = collectProviderCandidates({
    dataDir,
    provider: target,
    secrets: secretEntriesByProvider[target.providerId] ?? [],
    upstreamModelId: configuredModel?.id ?? parsedModel.modelId,
    protocol,
    isPoolFailover: false,
    nowMs,
  });
  const chosen = selectPrimaryCandidatesWithPreferredKey(collected, preferredKeyId);
  if (!chosen.length) {
    return {
      ok: false,
      httpStatus: 503,
      code: "no_candidates",
      message: `API Key 渠道「${target.displayName}」当前无可用密钥`,
      isPureLaborTarget: false,
    };
  }
  return {
    ok: true,
    isPureLaborTarget: false,
    isVirtualPoolRequest: false,
    hasPoolFailover: false,
    candidates: chosen,
  };
}

export function parseApiKeyRetryAfterMs(rawHeader: string | null, parsedJson?: Row): number | undefined {
  if (parsedJson) {
    const errObj = isRow(parsedJson.error) ? parsedJson.error : parsedJson;
    const directMs = errObj.retry_after_ms ?? errObj.retryAfterMs;
    if (typeof directMs === "number" && Number.isFinite(directMs) && directMs >= 0) return Math.round(directMs);
    const sec = errObj.retry_after ?? errObj.retryAfter;
    if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const trimmed = rawHeader?.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? Math.max(0, parsedDate - Date.now()) : undefined;
}

export interface ApiKeyStreamObservedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
}

export function extractUsageFromPayload(data: unknown): ApiKeyStreamObservedUsage | null {
  if (!isRow(data)) return null;
  const u = isRow(data.usage)
    ? data.usage
    : isRow(data.response) && isRow(data.response.usage)
      ? data.response.usage
      : null;
  if (!u) return null;
  const intOrNull = (...vals: unknown[]) =>
    vals.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ?? null;
  const inputTokens = intOrNull(u.prompt_tokens, u.input_tokens);
  const outputTokens = intOrNull(u.completion_tokens, u.output_tokens);
  const cachedTokens = intOrNull(
    isRow(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : undefined,
    isRow(u.input_tokens_details) ? u.input_tokens_details.cached_tokens : undefined,
  );
  const totalTokens =
    intOrNull(u.total_tokens) ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return { inputTokens, outputTokens, cachedTokens, totalTokens };
}

export function createApiKeyStreamObserver(
  isSse: boolean,
  protocol: LennyProtocolKind,
  opts?: { maxBufferBytes?: number },
) {
  const MAX_BUFFER = opts?.maxBufferBytes ?? 2 * 1024 * 1024;
  const decoder = new TextDecoder();
  let pending = "";
  let eventName = "";
  let dataBuf = "";
  let skipNonSse = false;
  let oversizeEvent = false;
  let oversizeLine = false;
  let oversizeDataLine = false;
  let oversizeTail = "";
  let oversizePendingTerminal = false;
  let oversizeSawNewline = false;
  let oversizeSeenNonWs = false;
  let oversizeStartedWithBrace = false;
  let oversizeBraceDepth = 0;
  let oversizeInString = false;
  let oversizeEscaped = false;
  let sawTerminal = false;
  let receiptId: string | undefined;

  const resetOversizeState = () => {
    oversizeEvent = false;
    oversizeTail = "";
    oversizePendingTerminal = false;
    oversizeSawNewline = false;
    oversizeSeenNonWs = false;
    oversizeStartedWithBrace = false;
    oversizeBraceDepth = 0;
    oversizeInString = false;
    oversizeEscaped = false;
  };

  const scanOversizeJsonBraces = (piece: string) => {
    for (let i = 0; i < piece.length; i += 1) {
      const ch = piece.charCodeAt(i);
      if (!oversizeSeenNonWs) {
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13) continue;
        oversizeSeenNonWs = true;
        oversizeStartedWithBrace = ch === 123; // '{'
      }
      if (!oversizeStartedWithBrace) return;
      if (oversizeInString) {
        if (oversizeEscaped) {
          oversizeEscaped = false;
        } else if (ch === 92) {
          oversizeEscaped = true;
        } else if (ch === 34) {
          oversizeInString = false;
        }
      } else if (ch === 34) {
        oversizeInString = true;
      } else if (ch === 123) {
        oversizeBraceDepth += 1;
      } else if (ch === 125) {
        oversizeBraceDepth -= 1;
      }
    }
  };
  let streamError: { code: string; message: string } | null = null;
  let usage: ApiKeyStreamObservedUsage | null = null;

  const mergeUsage = (nextUsage: ApiKeyStreamObservedUsage | null) => {
    if (!nextUsage) return;
    usage = {
      inputTokens: nextUsage.inputTokens ?? usage?.inputTokens ?? null,
      outputTokens: nextUsage.outputTokens ?? usage?.outputTokens ?? null,
      cachedTokens: nextUsage.cachedTokens ?? usage?.cachedTokens ?? null,
      totalTokens: nextUsage.totalTokens ?? usage?.totalTokens ?? null,
    };
  };

  const scanOversizeWindow = (piece: string) => {
    if (!piece) return;
    scanOversizeJsonBraces(piece);
    const win = oversizeTail + piece;
    oversizeTail = win.slice(-512);
    if (
      /"type"\s*:\s*"(?:error|response\.failed)"/.test(win) ||
      /"status"\s*:\s*"failed"/.test(win) ||
      /"finish_reason"\s*:\s*"error"/.test(win)
    ) {
      if (!streamError) {
        streamError = { code: eventName || "stream_error", message: "Upstream stream error" };
      }
    }
    if (/"type"\s*:\s*"response\.incomplete"/.test(win) || eventName === "response.incomplete") {
      if (/"reason"\s*:\s*"(?:max_output_tokens|max_tokens)"/i.test(win)) {
        oversizePendingTerminal = true;
      } else if (
        /"reason"\s*:\s*"(?!(?:max_output_tokens|max_tokens)")[^"]+"/i.test(win) &&
        !streamError
      ) {
        streamError = { code: "response.incomplete", message: "Upstream incomplete response" };
      }
    }
    if (
      /"type"\s*:\s*"(?:response\.completed|message_stop)"/.test(win) ||
      /"finish_reason"\s*:\s*"(?!error\b)[a-zA-Z0-9_-]+"/.test(win) ||
      /^\s*\[DONE\]\s*$/.test(win)
    ) {
      oversizePendingTerminal = true;
    }
    const usageMatch = /"usage"\s*:\s*(\{[^{}]{1,600}\})/.exec(win);
    if (usageMatch) {
      try {
        mergeUsage(extractUsageFromPayload({ usage: JSON.parse(usageMatch[1]) }));
      } catch (err) {
        void err;
      }
    }
  };

  const inspectJson = (parsed: unknown, ev: string) => {
    if (!isRow(parsed)) return;
    const id = (isRow(parsed.response) ? parsed.response.id : undefined) ?? parsed.id;
    if (typeof id === "string" && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(id)) receiptId ??= id;
    mergeUsage(extractUsageFromPayload(parsed));
    const type = typeof parsed.type === "string" ? parsed.type : "";
    const incReason =
      (isRow(parsed.response) && isRow(parsed.response.incomplete_details)
        ? parsed.response.incomplete_details.reason
        : undefined) ??
      (isRow(parsed.incomplete_details) ? parsed.incomplete_details.reason : undefined);
    if (ev === "response.incomplete" || type === "response.incomplete" || parsed.status === "incomplete") {
      if (typeof incReason === "string" && /^(?:max_output_tokens|max_tokens)$/i.test(incReason.trim())) {
        sawTerminal = true;
      } else if (!streamError) {
        streamError = {
          code: String(incReason ?? (type || ev || "response.incomplete")),
          message: String(incReason ?? "Upstream response incomplete"),
        };
      }
      return;
    }
    if (
      ev === "error" ||
      ev === "response.failed" ||
      type === "error" ||
      type === "response.failed" ||
      parsed.status === "failed" ||
      isRow(parsed.error)
    ) {
      const errObj = isRow(parsed.error)
        ? parsed.error
        : isRow(parsed.response) && isRow(parsed.response.error)
          ? parsed.response.error
          : parsed;
      if (!streamError) {
        streamError = {
          code: String(errObj.code ?? errObj.type ?? (type || ev || "stream_error")),
          message: String(errObj.message ?? (type || ev || "Upstream stream error")),
        };
      }
      return;
    }
    if (Array.isArray(parsed.choices)) {
      if (parsed.choices.some((c) => isRow(c) && c.finish_reason === "error")) {
        if (!streamError) streamError = { code: "stream_error", message: "Upstream choice finish_reason=error" };
        return;
      }
      if (
        parsed.choices.some(
          (c) =>
            isRow(c) &&
            typeof c.finish_reason === "string" &&
            c.finish_reason.trim().length > 0 &&
            c.finish_reason !== "error",
        )
      ) {
        sawTerminal = true;
      }
    }
    if (!isSse) {
      sawTerminal = true;
      return;
    }
    if (
      ev === "response.completed" ||
      type === "response.completed" ||
      ev === "message_stop" ||
      type === "message_stop" ||
      ((ev === "message_delta" || type === "message_delta") &&
        isRow(parsed.delta) &&
        typeof parsed.delta.stop_reason === "string" &&
        parsed.delta.stop_reason.length > 0)
    ) {
      sawTerminal = true;
    }
    void protocol;
  };

  const flushEvent = () => {
    const raw = dataBuf.trim();
    const ev = eventName;
    dataBuf = "";
    eventName = "";
    if (oversizeEvent) {
      const balancedComplete =
        oversizeSawNewline &&
        (!oversizeStartedWithBrace || (!oversizeInString && oversizeBraceDepth === 0));
      if (ev === "error" || ev === "response.failed") {
        if (!streamError) streamError = { code: ev, message: ev };
      } else if ((oversizePendingTerminal || ev === "response.completed" || ev === "message_stop") && balancedComplete) {
        sawTerminal = true;
      }
      resetOversizeState();
      return;
    }
    if (!raw) {
      if (ev === "error" || ev === "response.failed") {
        if (!streamError) streamError = { code: ev, message: ev };
      } else if (ev === "response.completed" || ev === "message_stop") {
        sawTerminal = true;
      }
      return;
    }
    if (raw === "[DONE]") {
      sawTerminal = true;
      return;
    }
    try {
      inspectJson(JSON.parse(raw), ev);
    } catch (err) {
      void err;
      if ((ev === "error" || ev === "response.failed") && !streamError) {
        streamError = { code: ev, message: raw };
      }
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      flushEvent();
      return;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const part = line.slice(5).replace(/^ /, "");
      if (oversizeEvent) {
        scanOversizeWindow(part);
        oversizeSawNewline = true;
      } else if (dataBuf.length + part.length > MAX_BUFFER) {
        resetOversizeState();
        oversizeEvent = true;
        if (dataBuf) {
          scanOversizeWindow(dataBuf);
          dataBuf = "";
        }
        scanOversizeWindow(part);
        oversizeSawNewline = true;
      } else {
        dataBuf += (dataBuf ? "\n" : "") + part;
      }
    }
  };

  const appendOversizePending = (rem: string) => {
    if (!oversizeLine) {
      oversizeLine = true;
      const combinedHead = pending.length < 32 ? pending + rem.slice(0, 32) : pending;
      oversizeDataLine = combinedHead.startsWith("data:");
      if (oversizeDataLine) {
        if (!oversizeEvent) {
          resetOversizeState();
          oversizeEvent = true;
          if (dataBuf) {
            scanOversizeWindow(dataBuf);
            dataBuf = "";
          }
        }
        if (pending.length >= 5) {
          scanOversizeWindow(pending.slice(5).replace(/^ /, ""));
          pending = "";
          scanOversizeWindow(rem);
        } else {
          const merged = pending + rem;
          pending = "";
          scanOversizeWindow(merged.slice(5).replace(/^ /, ""));
        }
      } else {
        pending = "";
      }
      return;
    }
    if (oversizeDataLine) {
      scanOversizeWindow(rem);
    }
  };

  return {
    push(chunk: Uint8Array) {
      const text = decoder.decode(chunk, { stream: true });
      if (!isSse) {
        if (!skipNonSse) {
          if (pending.length + text.length > MAX_BUFFER) {
            skipNonSse = true;
            pending = "";
          } else {
            pending += text;
          }
        }
        return;
      }
      let start = 0;
      for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
        const seg = text.slice(start, nl);
        if (oversizeLine) {
          if (oversizeDataLine) {
            if (seg) {
              scanOversizeWindow(seg.endsWith("\r") ? seg.slice(0, -1) : seg);
            }
            oversizeSawNewline = true;
          }
          oversizeLine = false;
          oversizeDataLine = false;
          pending = "";
        } else {
          processLine(pending + seg);
          pending = "";
        }
        start = nl + 1;
      }
      const rem = text.slice(start);
      if (!rem) return;
      if (oversizeLine || pending.length + rem.length > MAX_BUFFER) {
        appendOversizePending(rem);
      } else {
        pending += rem;
      }
    },
    finish() {
      const tail = decoder.decode();
      if (isSse) {
        if (oversizeLine) {
          if (oversizeDataLine && tail) {
            scanOversizeWindow(tail.endsWith("\r") ? tail.slice(0, -1) : tail);
          }
          oversizeLine = false;
          oversizeDataLine = false;
          pending = "";
        } else {
          if (tail) pending += tail;
          if (pending) {
            if (pending.length > MAX_BUFFER && pending.startsWith("data:")) {
              appendOversizePending("");
            } else {
              processLine(pending);
              pending = "";
            }
          }
        }
        flushEvent();
      } else if (!skipNonSse) {
        pending += tail;
        const trimmed = pending.trim();
        if (trimmed) {
          try {
            inspectJson(JSON.parse(trimmed), "");
          } catch (err) {
            void err;
            sawTerminal = true;
          }
        } else {
          sawTerminal = true;
        }
      } else {
        sawTerminal = true;
      }
      return { sawTerminal, streamError, usage, receiptId };
    },
  };
}
