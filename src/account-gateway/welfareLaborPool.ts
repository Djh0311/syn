import {
  syncWelfareHealthConfig, clearWelfareHealthForTests, welfareConsecutiveFailures, recordWelfareHealthFailure,
  recordWelfareHealthSuccess, isWelfareModelUnsupported, welfareStationPressure, welfareProbeDue, probeWelfareStation,
} from "./welfareLaborHealth";
export {
  acquireWelfareConcurrency,
  getWelfarePoolRuntimeSummary,
  isWelfareModelUnsupported,
  recordWelfareRound,
  welfareConsecutiveFailures,
} from "./welfareLaborHealth";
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

import {
  classifyApiKeyUpstreamFailure,
  isModelLevelNotFoundFailure,
  isResponsesEndpointUnsupportedFailure,
  isRetryableApiKeyFailureStatus,
  type ClassifiedApiKeyFailure,
} from "./welfareLaborStreamState";
export {
  classifyApiKeyUpstreamFailure,
  isModelLevelNotFoundFailure,
  isResponsesEndpointUnsupportedFailure,
  isRetryableApiKeyFailureStatus,
  type ClassifiedApiKeyFailure,
} from "./welfareLaborStreamState";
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
  clearWelfareHealthForTests();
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
  modelId?: string;
  cancellation?: "client_stop" | "connection_closed" | "client_timeout";
}): void {
  if (params.cancellation) return;
  const nowMs = params.nowMs ?? Date.now();
  const diag = {
    upstreamCode: params.upstreamCode,
    errorText: params.errorText,
    rawBody: params.rawBody,
  };
  if (isModelLevelNotFoundFailure(params.status, diag)) {
    if (params.modelId) recordWelfareHealthFailure({ ...params, nowMs, label: "model_unsupported", untilMs: nowMs + RESPONSES_UNSUPPORTED_TTL_MS });
    return;
  }
  if (
    params.protocol === "openai-responses" &&
    isResponsesEndpointUnsupportedFailure(params.status, diag)
  ) {
    recordWelfareHealthFailure({ ...params, nowMs, label: "interface_unsupported", untilMs: nowMs + RESPONSES_UNSUPPORTED_TTL_MS });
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

  const failures = welfareConsecutiveFailures(params.dataDir, params.providerId, params.keyId);
  const authInvalid = params.status === 401 || params.status === 402 || params.status === 403;
  const congested =
    params.status === 429 ||
    /concurr|overload|capacity|too many requests|rate.?limit|并发|饱和|限流|繁忙|过载/i.test(params.errorText ?? "");
  if (!authInvalid) durationMs = Math.min(15 * 60_000, durationMs * 2 ** Math.min(failures, 5));
  recordWelfareHealthFailure({ ...params, nowMs, label: authInvalid ? "auth_invalid" : congested ? "congested" : "cooldown", untilMs: nowMs + durationMs });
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
  recordWelfareHealthSuccess(params.dataDir, params.providerId, params.keyId);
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
  if (isWelfareModelUnsupported(dataDir, provider.providerId, protocol, wantedModelId, nowMs)) return null;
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
  for (const provider of providers) {
    if (syncWelfareHealthConfig(dataDir, provider)) {
      const prefix = providerUnsupportedSlot(dataDir, provider.providerId);
      responsesUnsupportedMap.delete(prefix);
      for (const key of keyCooldownMap.keys()) if (key.startsWith(prefix + "::")) keyCooldownMap.delete(key);
    }
  }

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
    poolReady.sort((a, b) => welfareStationPressure(dataDir, a.provider.providerId, nowMs) - welfareStationPressure(dataDir, b.provider.providerId, nowMs) || a.urgencyRank - b.urgencyRank || a.globalOrder - b.globalOrder);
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
      !isWelfareModelUnsupported(dataDir, target.providerId, protocol, configuredModel?.id ?? parsedModel.modelId, nowMs) &&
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
    otherPoolReady.sort(
      (a, b) =>
        welfareStationPressure(dataDir, a.provider.providerId, nowMs) -
          welfareStationPressure(dataDir, b.provider.providerId, nowMs) ||
        a.urgencyRank - b.urgencyRank ||
        a.globalOrder - b.globalOrder,
    );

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

export { createApiKeyStreamObserver, extractUsageFromPayload } from "./welfareLaborStreamObserver";
export type { ApiKeyStreamObservedUsage } from "./welfareLaborStreamObserver";

/** Metadata-only recovery checks. No inference request or user content is sent. */
export async function refreshWelfarePoolHealth(params: {
  dataDir: string; providers: readonly ApiKeyProviderPublic[]; poolEmpty: boolean;
  probe: (provider: ApiKeyProviderPublic) => Promise<number>;
  signal: AbortSignal;
  nowMs?: number;
}): Promise<void> {
  const policy = readGatewayBillingPolicy(params.dataDir);
  const jobs = params.providers.filter(provider =>
    isPureLaborProviderUsableForAutoPool(provider, policy) &&
    welfareProbeDue(params.dataDir, provider.providerId, params.poolEmpty, params.nowMs),
  ).map(provider => probeWelfareStation(params.dataDir, provider.providerId, () => params.probe(provider), params.nowMs).then(status => {
    if (status === undefined || status < 200 || status >= 300) return;
    // /models verifies reachability only. It cannot authorize clearing key auth or model/Responses failures.
    const prefix = providerUnsupportedSlot(params.dataDir, provider.providerId) + "::";
    const nowMs = params.nowMs ?? Date.now();
    for (const [key, rec] of keyCooldownMap) if (key.startsWith(prefix) && rec.untilMs <= nowMs) keyCooldownMap.delete(key);
  }));
  if (!jobs.length) return;
  params.signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(params.signal.reason ?? new Error("client_cancelled"));
    params.signal.addEventListener("abort", onAbort, { once: true });
    if (params.signal.aborted) onAbort();
  });
  try { await Promise.race([Promise.all(jobs), cancelled]); }
  finally { params.signal.removeEventListener("abort", onAbort); }
}
