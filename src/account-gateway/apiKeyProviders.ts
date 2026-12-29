import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applyApiKeyProvidersSyncBundle,
  findCarriedOverCredentialHeaders,
  hasApiKeyProviderSecretsFile,
  maxIsoTimestamp,
  nextMonotonicIso,
  normalizeProviderBaseUrlOrigin,
  readApiKeyProviderMetadataUnlocked,
  readApiKeyProviderSecretEntriesUnlocked,
  readApiKeyProviderSecretsUnlocked,
  readApiKeyTombstonesUnlocked,
  resolveCredentialStorePaths,
  writeApiKeyGroupPoliciesUnlocked,
  writeApiKeyProviderMetadataUnlocked,
  writeApiKeyProviderSecretEntriesUnlocked,
  writeApiKeyTombstonesUnlocked,
  type BundleApplyResult,
  type StoredApiKeySecretEntry,
} from "../infra/gateway/credentialBundleOwner";
import type { Row } from "../infra/gateway/storage";
import {
  API_KEY_PROVIDER_PRESETS,
  ApiKeyEntryPublic,
  ApiKeyGroupPolicy,
  ApiKeyGroupPolicyUpdateResult,
  ApiKeyProviderFetchModelsResult,
  ApiKeyProviderListResponse,
  ApiKeyProviderModel,
  ApiKeyProviderPublic,
  ApiKeyProviderTestResult,
  ApiKeyProviderUpsertInput,
  APIKEY_PROVIDER_ID_RE,
  formatApiKeyModelId,
  inferApiKeyModelVendor,
  isApiKeyModelEnabled,
  normalizeApiKeyProviderId,
  parseApiKeyModelId,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import { curateLiveModels } from "../shared/liveModelCurator";
import { inferApiKeyModelEfforts } from "../shared/modelEfforts";
import type { AcpModelDescriptor } from "../shared/protocol";
import { inferLennyModelProtocol, type NativeProtocolMatch } from "./lenny/nativeProtocol";
import {
  buildPureLaborAutoCatalogEntry,
  buildPureLaborAutoOpenAiEntry,
  normalizeGroupPolicyUpdate,
} from "./pureLaborCascade";
import { registerAccountSecrets, withSyncLock } from "./mcpVault";
import {
  dedupeModels,
  fetchApiKeyProviderModelsWithStore,
  forwardApiKeyChatCompletionWithStore,
  httpErr,
  maskKeyHint,
  maskProviderText,
  mergeFetchedApiKeyModels,
  normalizeAndValidateProviderBaseUrl,
  parseUpstreamModelsPayload,
  testApiKeyProviderConnectionWithStore,
  type ApiKeyProviderStoreOps,
} from "./apiKeyProviderProxy";
import { verifyApiKeyProviderModels } from "./apiKeyProviderVerify";
import {
  assertGatewayPaidMutationAuthorized, isEligibleAutoPureLaborModel, isEligibleAutoPureLaborProvider,
  readGatewayBillingPolicy, readGatewayPureLaborDefaults,
  bodyExpandsPaidConsent,
  hasDesktopOwnerConfirmHeader,
  parseManualApiKeySelectionHeader,
  type ManualSelectedApiKeyTarget,
} from "./paidBillingGate";
import { parseStoredApiKeyGroupPolicies, resolveEffectiveApiKeyGroupPolicies } from "../infra/gateway/apiKeyBundleHelpers";

const DEFAULT_AUTO_FETCH_TIMEOUT_MS = 6_000;

const AGGREGATOR_PROVIDER_RE =
  /\b(?:openrouter|siliconflow|together|fireworks|groq|aimlapi|poe)\b/i;

const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "cookie2",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
]);

function sanitizeCustomHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) {
      throw httpErr(`自定义请求头名称无效: ${key}`, 400, "invalid_header");
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase())) {
      throw httpErr(`不允许覆盖受保护的请求头: ${key}`, 400, "forbidden_header");
    }
    if (/[\r\n\0]/.test(rawVal)) {
      throw httpErr(`请求头 ${key} 的值包含非法控制字符`, 400, "invalid_header");
    }
    out[key] = rawVal.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function readMetadataUnlocked(dataDir: string): ApiKeyProviderPublic[] {
  return readApiKeyProviderMetadataUnlocked(dataDir);
}

function writeMetadataUnlocked(dataDir: string, providers: readonly ApiKeyProviderPublic[]): void {
  writeApiKeyProviderMetadataUnlocked(dataDir, providers);
}

function readSecretEntriesUnlocked(
  dataDir: string,
  providersMeta?: readonly Pick<ApiKeyProviderPublic, "providerId" | "keys">[],
): Record<string, StoredApiKeySecretEntry[]> {
  const entriesByProvider = readApiKeyProviderSecretEntriesUnlocked(dataDir, providersMeta);
  for (const list of Object.values(entriesByProvider)) {
    for (const item of list) {
      registerAccountSecrets({ apiKey: item.apiKey });
    }
  }
  return entriesByProvider;
}

function writeSecretEntriesUnlocked(
  dataDir: string,
  entriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
): void {
  for (const list of Object.values(entriesByProvider)) {
    for (const item of list) {
      registerAccountSecrets({ apiKey: item.apiKey });
    }
  }
  writeApiKeyProviderSecretEntriesUnlocked(dataDir, entriesByProvider);
}

function withProviderLock<T>(dataDir: string, fn: () => T): T {
  const paths = resolveCredentialStorePaths(dataDir);
  fs.mkdirSync(paths.gatewayDir, { recursive: true, mode: 0o700 });
  return withSyncLock(paths.apiLockFile, fn);
}

function isMultiVendorAggregator(
  provider: Pick<ApiKeyProviderPublic, "providerId" | "displayName" | "baseUrl">,
): boolean {
  return (
    AGGREGATOR_PROVIDER_RE.test(provider.providerId) ||
    AGGREGATOR_PROVIDER_RE.test(provider.displayName) ||
    AGGREGATOR_PROVIDER_RE.test(provider.baseUrl)
  );
}

function buildUserToggleOverrides(models: readonly ApiKeyProviderModel[]): Record<string, boolean> {
  const overrides: Record<string, boolean> = {};
  for (const model of models) {
    if (model.userToggled === true) {
      overrides[model.id] = model.enabled !== false;
    }
  }
  return overrides;
}

function curateProviderModels(
  provider: Pick<ApiKeyProviderPublic, "providerId" | "displayName" | "baseUrl" | "group">,
  models: readonly ApiKeyProviderModel[],
  overrideSource: readonly ApiKeyProviderModel[] = models,
): ApiKeyProviderModel[] {
  if (!models.length) return [];
  const overrides = buildUserToggleOverrides(overrideSource);
  const curated = curateLiveModels(models, overrides);
  const hasAnyDefaultEnabled = curated.some((m) => m.defaultEnabled);
  if (provider.group === "pure_labor" || (!hasAnyDefaultEnabled && !isMultiVendorAggregator(provider))) {
    return curated.map(({ defaultEnabled: _d, isFree: _f, ...rest }, idx) => {
      const src = models[idx];
      const hasOverride = Object.hasOwn(overrides, rest.id);
      return {
        ...rest,
        enabled: hasOverride ? overrides[rest.id] : src.enabled !== false,
      };
    });
  }
  return curated.map(({ defaultEnabled: _d, isFree: _f, ...rest }) => rest);
}

function applyProviderReadFilter(provider: ApiKeyProviderPublic): ApiKeyProviderPublic {
  const needsSyntheticKey = provider.hasApiKey && !provider.keys?.length;
  const curatedModels = provider.models.length
    ? curateProviderModels(provider, provider.models)
    : provider.models;
  if (!needsSyntheticKey && curatedModels === provider.models) return provider;
  return {
    ...provider,
    ...(needsSyntheticKey
      ? {
          keys: [{ id: "key-1", keyHint: provider.keyHint ?? "***", enabled: true }],
          keyCount: provider.keyCount ?? 1,
          activeKeyCount: provider.activeKeyCount ?? 1,
        }
      : {}),
    models: curatedModels,
  };
}

export function listApiKeyProviders(dataDir: string): ApiKeyProviderPublic[] {
  return readMetadataUnlocked(dataDir).map(applyProviderReadFilter);
}

export function getApiKeyProvider(dataDir: string, providerId: string): ApiKeyProviderPublic | undefined {
  const normId = providerId.trim().toLowerCase();
  const found = readMetadataUnlocked(dataDir).find((p) => p.providerId === normId);
  return found ? applyProviderReadFilter(found) : undefined;
}

export function getApiKeyProviderSecret(dataDir: string, providerId: string): string | undefined {
  const normId = providerId.trim().toLowerCase();
  const secrets = readApiKeyProviderSecretsUnlocked(dataDir);
  if (secrets[normId]) registerAccountSecrets({ apiKey: secrets[normId] });
  return secrets[normId];
}

export function getApiKeyProviderSecretEntries(
  dataDir: string,
  providerId: string,
): StoredApiKeySecretEntry[] {
  const normId = providerId.trim().toLowerCase();
  return readSecretEntriesUnlocked(dataDir)[normId] ?? [];
}

function allocateUniqueProviderId(baseRaw: string, existingIds: Set<string>): string {
  const base = normalizeApiKeyProviderId(baseRaw);
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 56)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base.slice(0, 48)}-${randomBytes(4).toString("hex")}`;
}

function allocateKeyEntryId(index: number, usedIds: Set<string>): string {
  for (let n = index + 1; n < 10_000; n += 1) {
    const cand = `key-${n}`;
    if (!usedIds.has(cand)) {
      usedIds.add(cand);
      return cand;
    }
  }
  const fallback = `key-${randomBytes(3).toString("hex")}`;
  usedIds.add(fallback);
  return fallback;
}

function selectPrimaryKeySecret(
  secretEntries: readonly StoredApiKeySecretEntry[],
  publicKeys?: readonly ApiKeyEntryPublic[],
): string | undefined {
  if (!secretEntries.length) return undefined;
  if (publicKeys?.length) {
    const byId = new Map(secretEntries.map((s) => [s.id, s.apiKey]));
    for (const k of publicKeys) {
      if (k.enabled && !k.skipReason && byId.has(k.id)) return byId.get(k.id);
    }
    for (const k of publicKeys) {
      if (k.enabled && byId.has(k.id)) return byId.get(k.id);
    }
  }
  return secretEntries[0]?.apiKey;
}

export function upsertApiKeyProvider(
  dataDir: string,
  rawInput: ApiKeyProviderUpsertInput | unknown,
  opts?: { targetProviderId?: string; requireExisting?: boolean },
): ApiKeyProviderPublic {
  const input = ApiKeyProviderUpsertInput.parse(rawInput);
  const baseUrl = normalizeAndValidateProviderBaseUrl(input.baseUrl);
  const parsedCustomHeaders =
    input.defaultHeaders !== undefined ? sanitizeCustomHeaders(input.defaultHeaders) : undefined;
  const nowIso = new Date().toISOString();

  return withProviderLock(dataDir, () => {
    const providers = readMetadataUnlocked(dataDir);
    const multiSecrets = readSecretEntriesUnlocked(dataDir, providers);
    const tombstones = readApiKeyTombstonesUnlocked(dataDir);
    const requestedId = (opts?.targetProviderId ?? input.providerId)?.trim().toLowerCase();

    let existingIndex = -1;
    if (requestedId) {
      if (!APIKEY_PROVIDER_ID_RE.test(requestedId)) {
        throw httpErr("providerId 格式无效", 400, "invalid_provider_id");
      }
      existingIndex = providers.findIndex((p) => p.providerId === requestedId);
      if (opts?.requireExisting && existingIndex < 0) {
        throw httpErr(`未找到 API Key 渠道: ${requestedId}`, 404, "provider_not_found");
      }
    }

    const existing = existingIndex >= 0 ? providers[existingIndex] : undefined;
    if (input.expectedUpdatedAt === null && existing) {
      throw httpErr("该渠道 ID 已存在，请换一个 ID 或编辑已有渠道", 409, "REVISION_CONFLICT");
    }
    if (typeof input.expectedUpdatedAt === "string" && existing?.updatedAt !== input.expectedUpdatedAt) {
      throw httpErr("该渠道已发生变化，请刷新目录后重试", 409, "REVISION_CONFLICT");
    }
    const providerId =
      existing?.providerId ??
      requestedId ??
      allocateUniqueProviderId(input.displayName, new Set(providers.map((p) => p.providerId)));
    const updatedAt = nextMonotonicIso(
      maxIsoTimestamp(existing?.updatedAt, tombstones[providerId]),
      Date.parse(nowIso),
    );

    const existingEntries = multiSecrets[providerId] ?? [];
    const existingOrigin = existing ? normalizeProviderBaseUrlOrigin(existing.baseUrl) : null;
    const targetOrigin = normalizeProviderBaseUrlOrigin(baseUrl);
    const hasVerifiedSameOrigin = Boolean(
      existing && existingOrigin !== null && targetOrigin !== null && existingOrigin === targetOrigin,
    );
    const originChanged = Boolean(existing && !hasVerifiedSameOrigin);
    const hasOrphanSecrets = !existing && existingEntries.length > 0;
    const canInheritExistingKeys = hasVerifiedSameOrigin;
    const existingSecretById = canInheritExistingKeys
      ? new Map(existingEntries.map((e) => [e.id, e.apiKey]))
      : new Map<string, string>();
    const existingPubById = canInheritExistingKeys
      ? new Map((existing?.keys ?? []).map((k) => [k.id, k]))
      : new Map<string, ApiKeyEntryPublic>();

    let secretsDirty = false;
    let nextSecretEntries: StoredApiKeySecretEntry[] = canInheritExistingKeys ? existingEntries : [];
    let nextPublicKeys: ApiKeyEntryPublic[] | undefined = canInheritExistingKeys ? existing?.keys : undefined;

    const incomingSingleKey = input.apiKey?.trim();
    if (input.clearApiKey) {
      if (Object.hasOwn(multiSecrets, providerId)) {
        delete multiSecrets[providerId];
        secretsDirty = true;
      }
      nextSecretEntries = [];
      nextPublicKeys = undefined;
    } else if (input.apiKeys !== undefined) {
      const usedIds = new Set<string>();
      const builtSecrets: StoredApiKeySecretEntry[] = [];
      const builtPublic: ApiKeyEntryPublic[] = [];

      input.apiKeys.forEach((entryInput, idx) => {
        const requestedKeyId = entryInput.id?.trim();
        const rawKeyVal = entryInput.apiKey?.trim();
        const singleLegacyFallback =
          canInheritExistingKeys &&
          existingEntries.length === 1 &&
          requestedKeyId &&
          (!existing?.keys?.length
            ? requestedKeyId === "key-1" ||
              requestedKeyId === "default" ||
              requestedKeyId === existingEntries[0].id
            : existing.keys.length === 1 &&
              (existing.keys[0].id === requestedKeyId ||
                requestedKeyId === "key-1" ||
                requestedKeyId === "default"))
            ? existingEntries[0].apiKey
            : undefined;
        const resolvedSecret =
          rawKeyVal ||
          (canInheritExistingKeys && requestedKeyId
            ? (existingSecretById.get(requestedKeyId) ?? singleLegacyFallback)
            : undefined);
        if (!resolvedSecret) return;

        let keyId = requestedKeyId || "";
        if (!keyId || usedIds.has(keyId)) {
          keyId = allocateKeyEntryId(idx, usedIds);
        } else {
          usedIds.add(keyId);
        }
        const prevPub = canInheritExistingKeys && requestedKeyId ? existingPubById.get(requestedKeyId) : undefined;
        const label =
          entryInput.label !== undefined ? entryInput.label.trim() || undefined : prevPub?.label;
        const enabled = entryInput.enabled ?? prevPub?.enabled ?? true;
        const urgencyTier = entryInput.urgencyTier ?? prevPub?.urgencyTier;
        const skipReason =
          entryInput.skipReason === null
            ? undefined
            : (entryInput.skipReason ?? prevPub?.skipReason);

        builtSecrets.push({ id: keyId, apiKey: resolvedSecret });
        builtPublic.push({
          id: keyId,
          keyHint: maskKeyHint(resolvedSecret),
          ...(label ? { label } : {}),
          enabled,
          ...(urgencyTier ? { urgencyTier } : {}),
          ...(skipReason ? { skipReason } : {}),
        });
      });

      if (incomingSingleKey && !builtSecrets.some((s) => s.apiKey === incomingSingleKey)) {
        const extraId = builtSecrets.length === 0 ? "default" : allocateKeyEntryId(builtSecrets.length, usedIds);
        builtSecrets.push({ id: extraId, apiKey: incomingSingleKey });
        builtPublic.push({
          id: extraId,
          keyHint: maskKeyHint(incomingSingleKey),
          enabled: true,
        });
      }

      if (originChanged && existingEntries.length > 0 && input.apiKeys.length > 0 && builtSecrets.length === 0) {
        throw httpErr(
          "站点域名（协议/主机/端口）已变更，禁止沿用原站 API Key，请为新站点重新填写 API Key 或明确清空密钥",
          409,
          "PROVIDER_ORIGIN_CHANGED",
        );
      }

      if (builtSecrets.length > 0) {
        multiSecrets[providerId] = builtSecrets;
      } else {
        delete multiSecrets[providerId];
      }
      nextSecretEntries = builtSecrets;
      nextPublicKeys = builtPublic.length > 0 ? builtPublic : undefined;
      secretsDirty = true;
    } else if (incomingSingleKey) {
      const singleId =
        canInheritExistingKeys && existing?.keys?.length === 1 ? existing.keys[0].id : "default";
      nextSecretEntries = [{ id: singleId, apiKey: incomingSingleKey }];
      multiSecrets[providerId] = nextSecretEntries;
      if (canInheritExistingKeys && existing?.keys?.length) {
        const firstPrev = existing.keys[0];
        nextPublicKeys = [
          {
            id: singleId,
            keyHint: maskKeyHint(incomingSingleKey),
            ...(firstPrev?.label ? { label: firstPrev.label } : {}),
            enabled: firstPrev?.enabled ?? true,
            ...(firstPrev?.urgencyTier ? { urgencyTier: firstPrev.urgencyTier } : {}),
            ...(firstPrev?.skipReason ? { skipReason: firstPrev.skipReason } : {}),
          },
        ];
      } else {
        nextPublicKeys = undefined;
      }
      secretsDirty = true;
    } else if (originChanged && existingEntries.length > 0) {
      throw httpErr(
        "站点域名（协议/主机/端口）已变更，禁止沿用原站 API Key，请为新站点重新填写 API Key 或明确清空密钥",
        409,
        "PROVIDER_ORIGIN_CHANGED",
      );
    } else if (hasOrphanSecrets) {
      // Never inherit or leave behind orphan secrets whose original provider metadata/origin is missing.
      delete multiSecrets[providerId];
      secretsDirty = true;
    }

    const primarySecret = selectPrimaryKeySecret(nextSecretEntries, nextPublicKeys);
    const hasApiKey = nextSecretEntries.length > 0;
    const keyHint = primarySecret ? maskKeyHint(primarySecret) : undefined;
    const keyCount = hasApiKey ? nextSecretEntries.length : undefined;
    const activeKeyCount = hasApiKey
      ? nextPublicKeys?.length
        ? nextPublicKeys.filter((k) => k.enabled && !k.skipReason).length
        : nextSecretEntries.length
      : undefined;

    const group = input.group ?? existing?.group;
    const autoRotate = input.autoRotate ?? existing?.autoRotate;
    const urgencyTier = input.urgencyTier ?? existing?.urgencyTier;
    const requiresNonUsNode = input.requiresNonUsNode ?? existing?.requiresNonUsNode;
    const skipReason =
      input.skipReason === null ? undefined : (input.skipReason ?? existing?.skipReason);
    const allowPaid =
      input.allowPaid !== undefined ? input.allowPaid : originChanged ? undefined : existing?.allowPaid;

    const displayName = input.displayName.trim();
    const existingModelsById = !originChanged
      ? new Map((existing?.models ?? []).map((m) => [m.id, m]))
      : new Map<string, ApiKeyProviderModel>();
    const nextModels =
      input.models !== undefined
        ? dedupeModels(input.models).map((model) => {
            const { pricing: incomingPricing, ...restModel } = model;
            const existingPricing = existingModelsById.get(model.id)?.pricing;
            const pNum = incomingPricing?.prompt != null ? Number(incomingPricing.prompt) : null;
            const cNum = incomingPricing?.completion != null ? Number(incomingPricing.completion) : null;
            const incomingPaidOnly =
              incomingPricing &&
              ((pNum !== null && Number.isFinite(pNum) && pNum > 0) ||
                (cNum !== null && Number.isFinite(cNum) && cNum > 0) ||
                incomingPricing.isFree === false)
                ? {
                    ...(incomingPricing.prompt !== undefined ? { prompt: incomingPricing.prompt } : {}),
                    ...(incomingPricing.completion !== undefined ? { completion: incomingPricing.completion } : {}),
                    isFree: false,
                  }
                : undefined;
            const safePricing = existingPricing ?? incomingPaidOnly;
            return {
              ...restModel,
              ...(safePricing !== undefined ? { pricing: safePricing } : {}),
              vendor:
                model.vendor?.trim() ||
                inferApiKeyModelVendor({
                  id: model.id,
                  displayName: model.displayName,
                  providerDisplayName: displayName,
                }),
            };
          })
        : originChanged
          ? (existing?.models ?? []).map(({ allowPaid: _oldAllowPaid, pricing: _oldPricing, ...rest }) => rest)
          : (existing?.models ?? []);
    if (originChanged && parsedCustomHeaders && existing?.defaultHeaders) {
      const carriedCredentialHeaders = findCarriedOverCredentialHeaders(
        existing.defaultHeaders,
        parsedCustomHeaders,
      );
      if (carriedCredentialHeaders.length > 0) {
        throw httpErr(
          `站点域名（协议/主机/端口）已变更，禁止沿用原站认证类自定义请求头（${carriedCredentialHeaders.join("、")}），请清空或为新站点重新填写`,
          409,
          "PROVIDER_ORIGIN_CHANGED",
        );
      }
    }
    const defaultHeaders =
      input.defaultHeaders !== undefined
        ? parsedCustomHeaders
        : originChanged
          ? undefined
          : existing?.defaultHeaders;

    const nextRecord: ApiKeyProviderPublic = ApiKeyProviderPublic.parse({
      providerId,
      displayName,
      baseUrl,
      enabled: input.enabled ?? existing?.enabled ?? true,
      hasApiKey,
      ...(keyHint ? { keyHint } : {}),
      ...(group ? { group } : {}),
      ...(autoRotate !== undefined ? { autoRotate } : {}),
      ...(urgencyTier ? { urgencyTier } : {}),
      ...(requiresNonUsNode !== undefined ? { requiresNonUsNode } : {}),
      ...(skipReason ? { skipReason } : {}),
      ...(allowPaid !== undefined ? { allowPaid } : {}),
      ...(nextPublicKeys?.length ? { keys: nextPublicKeys } : {}),
      ...(keyCount !== undefined ? { keyCount } : {}),
      ...(activeKeyCount !== undefined ? { activeKeyCount } : {}),
      models: nextModels,
      ...(defaultHeaders ? { defaultHeaders } : {}),
      createdAt: existing?.createdAt ?? updatedAt,
      updatedAt,
      ...(!originChanged && existing?.lastFetchedAt ? { lastFetchedAt: existing.lastFetchedAt } : {}),
      ...(!originChanged && existing?.lastError ? { lastError: existing.lastError } : {}),
    });

    if (secretsDirty || !hasApiKeyProviderSecretsFile(dataDir)) {
      writeSecretEntriesUnlocked(dataDir, multiSecrets);
    }
    const nextList = [...providers];
    if (existingIndex >= 0) nextList[existingIndex] = nextRecord;
    else nextList.push(nextRecord);
    writeMetadataUnlocked(dataDir, nextList);
    if (Object.hasOwn(tombstones, providerId)) {
      delete tombstones[providerId];
      writeApiKeyTombstonesUnlocked(dataDir, tombstones);
    }
    return applyProviderReadFilter(nextRecord);
  });
}

export function deleteApiKeyProvider(dataDir: string, providerId: string): { ok: true; providerId: string } {
  const normId = providerId.trim().toLowerCase();
  if (!APIKEY_PROVIDER_ID_RE.test(normId)) {
    throw httpErr("providerId 格式无效", 400, "invalid_provider_id");
  }
  return withProviderLock(dataDir, () => {
    const providers = readMetadataUnlocked(dataDir);
    const idx = providers.findIndex((p) => p.providerId === normId);
    if (idx < 0) {
      throw httpErr(`未找到 API Key 渠道: ${normId}`, 404, "provider_not_found");
    }
    const existing = providers[idx];
    const tombstones = readApiKeyTombstonesUnlocked(dataDir);
    tombstones[normId] = nextMonotonicIso(maxIsoTimestamp(existing.updatedAt, tombstones[normId]));
    const nextList = providers.filter((p) => p.providerId !== normId);
    const multiSecrets = readSecretEntriesUnlocked(dataDir, providers);
    if (Object.hasOwn(multiSecrets, normId)) {
      delete multiSecrets[normId];
      writeSecretEntriesUnlocked(dataDir, multiSecrets);
    }
    writeMetadataUnlocked(dataDir, nextList);
    writeApiKeyTombstonesUnlocked(dataDir, tombstones);
    return { ok: true, providerId: normId };
  });
}

function recordProviderFetchState(
  dataDir: string,
  providerId: string,
  patch: { models?: ApiKeyProviderModel[]; lastFetchedAt?: string; lastError?: string | null },
): ApiKeyProviderPublic {
  return withProviderLock(dataDir, () => {
    const providers = readMetadataUnlocked(dataDir);
    const idx = providers.findIndex((p) => p.providerId === providerId);
    if (idx < 0) throw httpErr(`未找到 API Key 渠道: ${providerId}`, 404, "provider_not_found");
    const cur = providers[idx];
    let nextModels = cur.models;
    if (patch.models !== undefined) {
      const prevById = new Map(cur.models.map((m) => [m.id, m]));
      const merged = mergeFetchedApiKeyModels(cur.models, patch.models, cur.displayName).map((m) => {
        const prev = prevById.get(m.id);
        return prev?.userToggled === true ? { ...m, userToggled: true, enabled: prev.enabled } : m;
      });
      nextModels = curateProviderModels(cur, merged, cur.models);
    }
    const next: ApiKeyProviderPublic = ApiKeyProviderPublic.parse({
      ...cur,
      ...(patch.models !== undefined ? { models: nextModels } : {}),
      ...(patch.lastFetchedAt !== undefined ? { lastFetchedAt: patch.lastFetchedAt } : {}),
      ...(patch.lastError === null
        ? { lastError: undefined }
        : patch.lastError !== undefined
          ? { lastError: patch.lastError }
          : {}),
      updatedAt: nextMonotonicIso(cur.updatedAt),
    });
    const nextList = [...providers];
    nextList[idx] = next;
    writeMetadataUnlocked(dataDir, nextList);
    return applyProviderReadFilter(next);
  });
}

function isLoopbackBaseUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const host = new URL(rawUrl).hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export interface UpsertApiKeyProviderAutoFetchOptions {
  targetProviderId?: string;
  requireExisting?: boolean;
  autoFetch?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function upsertApiKeyProviderWithAutoFetch(
  dataDir: string,
  rawInput: ApiKeyProviderUpsertInput | unknown,
  opts?: UpsertApiKeyProviderAutoFetchOptions,
): Promise<{ provider: ApiKeyProviderPublic; autoFetched: boolean; autoFetchError?: string }> {
  const rawRecord = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
  const requestedId = (
    opts?.targetProviderId ?? (typeof rawRecord.providerId === "string" ? rawRecord.providerId : undefined)
  )?.trim().toLowerCase();
  const existing = requestedId ? getApiKeyProvider(dataDir, requestedId) : undefined;
  const saved = upsertApiKeyProvider(dataDir, rawInput, {
    targetProviderId: opts?.targetProviderId,
    requireExisting: opts?.requireExisting,
  });

  if (opts?.autoFetch === false || !saved.enabled) {
    return { provider: saved, autoFetched: false };
  }

  const explicitModelsProvided = Array.isArray(rawRecord.models);
  const hasNewSingleKey = typeof rawRecord.apiKey === "string" && rawRecord.apiKey.trim().length > 0;
  const hasNewMultiKey =
    Array.isArray(rawRecord.apiKeys) &&
    rawRecord.apiKeys.some(
      (k) =>
        Boolean(k && typeof k === "object") &&
        typeof (k as { apiKey?: unknown }).apiKey === "string" &&
        (k as { apiKey: string }).apiKey.trim().length > 0,
    );
  const baseUrlChanged = Boolean(existing && existing.baseUrl !== saved.baseUrl);
  const shouldFetch =
    opts?.autoFetch === true ||
    (!explicitModelsProvided && (hasNewSingleKey || hasNewMultiKey || baseUrlChanged || saved.models.length === 0));
  if (!shouldFetch) {
    return { provider: saved, autoFetched: false };
  }

  if (
    process.env.VITEST === "true" &&
    opts?.autoFetch !== true &&
    !opts?.fetchImpl &&
    !isLoopbackBaseUrl(saved.baseUrl)
  ) {
    return { provider: saved, autoFetched: false };
  }

  try {
    const fetched = await fetchApiKeyProviderModelsWithStore(storeOps, dataDir, saved.providerId, {
      fetchImpl: opts?.fetchImpl,
      timeoutMs: opts?.timeoutMs ?? DEFAULT_AUTO_FETCH_TIMEOUT_MS,
    });
    return { provider: fetched.provider, autoFetched: true };
  } catch (err) {
    const apiKey = getApiKeyProviderSecret(dataDir, saved.providerId);
    const safeMsg = maskProviderText(
      err instanceof Error ? err.message : String(err ?? "自动拉取模型失败"),
      apiKey,
    );
    console.warn(`[ApiKeyProviders] 保存后自动拉取 ${saved.providerId} 模型失败（已保留渠道配置）: ${safeMsg}`);
    return {
      provider: getApiKeyProvider(dataDir, saved.providerId) ?? saved,
      autoFetched: false,
      autoFetchError: safeMsg,
    };
  }
}

const storeOps: ApiKeyProviderStoreOps = {
  getProvider: getApiKeyProvider,
  getSecret: getApiKeyProviderSecret,
  listProviders: listApiKeyProviders,
  getAllSecretEntries: (dataDir) => readSecretEntriesUnlocked(dataDir),
  getGroupPolicies: getApiKeyGroupPolicies,
  recordFetchState: recordProviderFetchState,
};

// Read the stored order before the legacy resolver inserts its built-in defaults.
function storedGroupPolicies(dataDir: string) {
  const { apiMetaFile } = resolveCredentialStorePaths(dataDir);
  const raw = fs.existsSync(apiMetaFile) ? fs.readFileSync(apiMetaFile, "utf8").trim() : "";
  return parseStoredApiKeyGroupPolicies(raw ? JSON.parse(raw) : {});
}

export function getApiKeyGroupPolicies(dataDir: string): Record<string, ApiKeyGroupPolicy> {
  const stored = storedGroupPolicies(dataDir);
  const effective = resolveEffectiveApiKeyGroupPolicies(stored);
  if (!stored.pure_labor?.modelOrder.length) {
    effective.pure_labor.modelOrder = readGatewayPureLaborDefaults(dataDir).modelOrder.map(entry => ({ ...entry }));
  }
  return effective;
}

export function updateApiKeyGroupPolicy(
  dataDir: string,
  rawInput: unknown,
): ApiKeyGroupPolicyUpdateResult {
  const { groupId, policy } = normalizeGroupPolicyUpdate(rawInput);
  return withProviderLock(dataDir, () => {
    const current = storedGroupPolicies(dataDir);
    const nextPolicies: Record<string, ApiKeyGroupPolicy> = {
      ...current,
      [groupId]: policy,
    };
    writeApiKeyGroupPoliciesUnlocked(dataDir, nextPolicies);
    const refreshed = getApiKeyGroupPolicies(dataDir);
    return ApiKeyGroupPolicyUpdateResult.parse({
      groupId,
      policy: refreshed[groupId] ?? policy,
      groupPolicies: refreshed,
    });
  });
}

export async function fetchApiKeyProviderModels(
  dataDir: string,
  providerId: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ApiKeyProviderFetchModelsResult> {
  return fetchApiKeyProviderModelsWithStore(storeOps, dataDir, providerId, opts);
}

export async function testApiKeyProviderConnection(
  dataDir: string,
  providerId: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ApiKeyProviderTestResult> {
  return testApiKeyProviderConnectionWithStore(storeOps, dataDir, providerId, opts);
}

export async function forwardApiKeyChatCompletion(params: {
  dataDir: string;
  requestedModel: string;
  body: Row;
  req: IncomingMessage;
  res: ServerResponse;
  sendJson: (res: ServerResponse, data: unknown, status?: number) => void;
  callId: string;
  requestId?: string;
  turnId?: string;
  nativeProto?: NativeProtocolMatch;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  firstChunkMs?: number;
  streamIdleMs?: number;
  explicitPaidConsent?: boolean;
  manualSelectedTarget?: ManualSelectedApiKeyTarget;
  logUsage?: (record: Row) => void;
}): Promise<boolean> {
  const parsedModel = parseApiKeyModelId(params.requestedModel);
  if (!parsedModel) return false;
  return forwardApiKeyChatCompletionWithStore(storeOps, { ...params, parsedModel });
}

function collectEligiblePureLaborPoolModels(dataDir: string, providers: readonly ApiKeyProviderPublic[]): Array<{
  id: string;
  baseName: string;
  vendor: string;
  contextWindow?: number;
  requiresNonUsNode: boolean;
}> {
  const billingPolicy = readGatewayBillingPolicy(dataDir);
  const eligibleProviders = providers.filter(p => isEligibleAutoPureLaborProvider(p, billingPolicy));
  if (!eligibleProviders.length) return [];

  const byModelId = new Map<
    string,
    {
      id: string;
      baseName: string;
      vendor: string;
      contextWindow?: number;
      allNonUs: boolean;
    }
  >();

  for (const provider of eligibleProviders) {
    for (const model of provider.models) {
      if (!isEligibleAutoPureLaborModel(provider, model, billingPolicy)) continue;
      const key = model.id.trim().toLowerCase();
      const baseName = model.displayName?.trim() || model.id;
      const vendor =
        model.vendor?.trim() ||
        inferApiKeyModelVendor({
          id: model.id,
          displayName: model.displayName,
          providerDisplayName: provider.displayName,
        });
      const existing = byModelId.get(key);
      if (!existing) {
        byModelId.set(key, {
          id: model.id,
          baseName,
          vendor,
          ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
          allNonUs: provider.requiresNonUsNode === true,
        });
      } else {
        if (model.contextWindow && (!existing.contextWindow || model.contextWindow > existing.contextWindow)) {
          existing.contextWindow = model.contextWindow;
        }
        if (provider.requiresNonUsNode !== true) {
          existing.allNonUs = false;
        }
      }
    }
  }

  return [...byModelId.values()].map((item) => ({
    id: item.id,
    baseName: item.baseName,
    vendor: item.vendor,
    ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}),
    requiresNonUsNode: item.allNonUs,
  }));
}

export function listEnabledApiKeyCatalogModels(dataDir: string): AcpModelDescriptor[] {
  const providers = listApiKeyProviders(dataDir);
  const groupPolicies = getApiKeyGroupPolicies(dataDir);
  const poolModels = collectEligiblePureLaborPoolModels(dataDir, providers);
  const out: AcpModelDescriptor[] = [];

  const autoEntry = buildPureLaborAutoCatalogEntry({
    poolModels,
    policy: groupPolicies.pure_labor,
  });
  if (autoEntry) out.push(autoEntry);

  for (const poolModel of poolModels) {
    const poolModelId = formatApiKeyModelId(PURE_LABOR_POOL_PROVIDER_ID, poolModel.id);
    const inferredProto = inferLennyModelProtocol(poolModelId);
    const inferredEfforts = inferApiKeyModelEfforts(poolModel.id);
    out.push({
      modelId: poolModelId,
      name: `${poolModel.baseName} (纯苦力自动轮换池)`,
      vendor: poolModel.vendor,
      group: poolModel.vendor,
      familyId: poolModelId,
      familyName: `${poolModel.baseName} · 纯苦力自动轮换池`,
      ...(inferredEfforts.efforts.length ? { efforts: inferredEfforts.efforts } : {}),
      ...(inferredEfforts.defaultEffort ? { defaultEffort: inferredEfforts.defaultEffort } : {}),
      ...(poolModel.contextWindow ? { contextWindow: poolModel.contextWindow } : {}),
      ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
      apiKeyGroup: "pure_labor",
      ...(poolModel.requiresNonUsNode ? { requiresNonUsNode: true } : {}),
      capabilitySource: "gateway_snapshot",
    });
  }

  for (const provider of providers) {
    if (!provider.enabled) continue;
    const apiKeyGroup = provider.group ?? "standard";
    for (const model of provider.models) {
      if (!isApiKeyModelEnabled(model)) continue;
      const modelId = formatApiKeyModelId(provider.providerId, model.id);
      const inferredProto = apiKeyGroup === "pure_labor" ? inferLennyModelProtocol(modelId) : undefined;
      const inferredEfforts = inferApiKeyModelEfforts(model.id);
      const baseName = model.displayName?.trim() || model.id;
      const vendor =
        model.vendor?.trim() ||
        inferApiKeyModelVendor({
          id: model.id,
          displayName: model.displayName,
          providerDisplayName: provider.displayName,
        });
      out.push({
        modelId,
        name: baseName,
        vendor,
        group: vendor,
        familyId: modelId,
        familyName: `${baseName} · ${provider.displayName}`,
        ...(inferredEfforts.efforts.length ? { efforts: inferredEfforts.efforts } : {}),
        ...(inferredEfforts.defaultEffort ? { defaultEffort: inferredEfforts.defaultEffort } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
        apiKeyGroup,
        ...(provider.requiresNonUsNode !== undefined ? { requiresNonUsNode: provider.requiresNonUsNode } : {}),
        capabilitySource: "gateway_snapshot",
      });
    }
  }
  return out;
}

type OpenAiCatalogModel = {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  vendor: string;
  display_name: string;
  provider_display_name: string;
  api_key_group: "standard" | "pure_labor";
  reasoning: boolean;
  reasoning_levels: string[];
  default_effort?: string;
  protocol?: ReturnType<typeof inferLennyModelProtocol>;
  context_window?: number;
};

export function listEnabledApiKeyOpenAiModels(dataDir: string): OpenAiCatalogModel[] {
  const providers = listApiKeyProviders(dataDir);
  const groupPolicies = getApiKeyGroupPolicies(dataDir);
  const poolModels = collectEligiblePureLaborPoolModels(dataDir, providers);
  const out: OpenAiCatalogModel[] = [];

  const autoOpenAi = buildPureLaborAutoOpenAiEntry({
    poolModels,
    policy: groupPolicies.pure_labor,
  });
  if (autoOpenAi) out.push(autoOpenAi);

  for (const poolModel of poolModels) {
    const id = formatApiKeyModelId(PURE_LABOR_POOL_PROVIDER_ID, poolModel.id);
    const inferredProto = inferLennyModelProtocol(id);
    const inferredEfforts = inferApiKeyModelEfforts(poolModel.id);
    out.push({
      id,
      object: "model",
      created: 0,
      owned_by: PURE_LABOR_POOL_PROVIDER_ID,
      vendor: poolModel.vendor,
      display_name: `${poolModel.baseName} (纯苦力自动轮换池)`,
      provider_display_name: "纯苦力自动轮换池",
      api_key_group: "pure_labor",
      reasoning: inferredEfforts.efforts.length > 0,
      reasoning_levels: inferredEfforts.efforts,
      ...(inferredEfforts.defaultEffort ? { default_effort: inferredEfforts.defaultEffort } : {}),
      ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
      ...(poolModel.contextWindow ? { context_window: poolModel.contextWindow } : {}),
    });
  }

  for (const provider of providers) {
    if (!provider.enabled) continue;
    const apiKeyGroup = provider.group ?? "standard";
    for (const model of provider.models) {
      if (!isApiKeyModelEnabled(model)) continue;
      const id = formatApiKeyModelId(provider.providerId, model.id);
      const inferredProto = apiKeyGroup === "pure_labor" ? inferLennyModelProtocol(id) : undefined;
      const inferredEfforts = inferApiKeyModelEfforts(model.id);
      const vendor =
        model.vendor?.trim() ||
        inferApiKeyModelVendor({
          id: model.id,
          displayName: model.displayName,
          providerDisplayName: provider.displayName,
        });
      out.push({
        id,
        object: "model",
        created: 0,
        owned_by: provider.providerId,
        vendor,
        display_name: model.displayName?.trim() || model.id,
        provider_display_name: provider.displayName,
        api_key_group: apiKeyGroup,
        reasoning: inferredEfforts.efforts.length > 0,
        reasoning_levels: inferredEfforts.efforts,
        ...(inferredEfforts.defaultEffort ? { default_effort: inferredEfforts.defaultEffort } : {}),
        ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
        ...(model.contextWindow ? { context_window: model.contextWindow } : {}),
      });
    }
  }
  return out;
}

export function applyApiKeyProviderSyncBundle(
  dataDir: string,
  rawBundle: unknown,
): BundleApplyResult {
  return applyApiKeyProvidersSyncBundle(dataDir, rawBundle);
}

function assertTrustedLoopbackOwnerDelivery(req: IncomingMessage, expectedStorageId?: string): void {
  const remoteAddr = req.socket?.remoteAddress ?? "";
  const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddr);
  const hasBrowserHeaders =
    req.headers.origin !== undefined ||
    req.headers["sec-fetch-site"] !== undefined ||
    req.headers.referer !== undefined;
  if (!isLoopback || hasBrowserHeaders) {
    throw httpErr("Forbidden", 403, "forbidden");
  }
  if (expectedStorageId) {
    const incomingId =
      typeof req.headers["x-syn-storage-id"] === "string" ? req.headers["x-syn-storage-id"] : "";
    const idMatches = Boolean(
      incomingId &&
        Buffer.byteLength(incomingId) === Buffer.byteLength(expectedStorageId) &&
        timingSafeEqual(Buffer.from(incomingId), Buffer.from(expectedStorageId)),
    );
    if (!idMatches) {
      throw httpErr("Forbidden", 403, "forbidden");
    }
  }
}

export async function handleApiKeyProviderAdminRoute(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  dataDir: string;
  readBody: (req: IncomingMessage) => Promise<Row>;
  sendJson: (res: ServerResponse, data: unknown, status?: number) => void;
  fetchImpl?: typeof fetch;
  storageId?: string;
}): Promise<boolean> {
  const { req, res, path, dataDir, readBody, sendJson, fetchImpl, storageId } = opts;

  if (path === "/api/api-key-providers/sync-apply") {
    if (req.method !== "POST") throw httpErr("Method not allowed", 405, "method_not_allowed");
    assertTrustedLoopbackOwnerDelivery(req, storageId);
    const body = await readBody(req);
    sendJson(res, applyApiKeyProviderSyncBundle(dataDir, body));
    return true;
  }

  if (path === "/api/api-key-providers") {
    if (req.method === "GET") {
      sendJson(
        res,
        ApiKeyProviderListResponse.parse({
          providers: listApiKeyProviders(dataDir),
          groupPolicies: getApiKeyGroupPolicies(dataDir),
        }),
      );
      return true;
    }
    if (req.method === "POST") {
      const body = await readBody(req);
      if (bodyExpandsPaidConsent(listApiKeyProviders(dataDir), body)) {
        assertGatewayPaidMutationAuthorized(req.headers, "开启按量付费许可");
      }
      const autoFetch =
        body.skipAutoFetch === true ? false : typeof body.autoFetch === "boolean" ? body.autoFetch : undefined;
      const { provider } = await upsertApiKeyProviderWithAutoFetch(dataDir, body, { autoFetch, fetchImpl });
      sendJson(res, { provider }, 201);
      return true;
    }
    throw httpErr("Method not allowed", 405, "method_not_allowed");
  }

  const groupPolicyMatch = /^\/api\/api-key-providers\/groups\/([^/]+)\/policy$/.exec(path);
  if (groupPolicyMatch) {
    if (req.method !== "PUT") throw httpErr("Method not allowed", 405, "method_not_allowed");
    const groupId = decodeURIComponent(groupPolicyMatch[1]);
    const body = await readBody(req);
    const result = updateApiKeyGroupPolicy(dataDir, { ...body, groupId });
    sendJson(res, result);
    return true;
  }

  const itemMatch = /^\/api\/api-key-providers\/([^/]+)$/.exec(path);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]);
    if (req.method === "PUT") {
      const body = await readBody(req);
      if (bodyExpandsPaidConsent(listApiKeyProviders(dataDir), body, id)) {
        assertGatewayPaidMutationAuthorized(req.headers, "开启按量付费许可");
      }
      const autoFetch =
        body.skipAutoFetch === true ? false : typeof body.autoFetch === "boolean" ? body.autoFetch : undefined;
      const { provider } = await upsertApiKeyProviderWithAutoFetch(
        dataDir,
        { ...body, providerId: id },
        { targetProviderId: id, autoFetch, fetchImpl },
      );
      sendJson(res, { provider });
      return true;
    }
    if (req.method === "DELETE") {
      sendJson(res, deleteApiKeyProvider(dataDir, id));
      return true;
    }
    throw httpErr("Method not allowed", 405, "method_not_allowed");
  }

  const fetchMatch = /^\/api\/api-key-providers\/([^/]+)\/fetch-models$/.exec(path);
  if (fetchMatch) {
    if (req.method !== "POST") throw httpErr("Method not allowed", 405, "method_not_allowed");
    const id = decodeURIComponent(fetchMatch[1]);
    const result = await fetchApiKeyProviderModels(dataDir, id, { fetchImpl });
    sendJson(res, result);
    return true;
  }

  const testMatch = /^\/api\/api-key-providers\/([^/]+)\/test$/.exec(path);
  if (testMatch) {
    if (req.method !== "POST") throw httpErr("Method not allowed", 405, "method_not_allowed");
    const id = decodeURIComponent(testMatch[1]);
    const result = await testApiKeyProviderConnection(dataDir, id, { fetchImpl });
    sendJson(res, result);
    return true;
  }

  const verifyMatch = /^\/api\/api-key-providers\/([^/]+)\/verify$/.exec(path);
  if (verifyMatch) {
    if (req.method !== "POST") throw httpErr("Method not allowed", 405, "method_not_allowed");
    const id = decodeURIComponent(verifyMatch[1]);
    const hasPayload =
      Boolean(req.headers["transfer-encoding"]) || Number(req.headers["content-length"] ?? 0) > 0;
    const body = hasPayload ? await readBody(req) : {};
    if (body.allowPaid === true) {
      assertGatewayPaidMutationAuthorized(req.headers, "执行按量付费模型验真");
    }
    const isPureLaborOnly =
      req.headers["x-syn-pure-labor-only"] === "1" ||
      (Array.isArray(req.headers["x-syn-pure-labor-only"]) &&
        req.headers["x-syn-pure-labor-only"].includes("1"));
    const isOwnerDesktopVerify = !isPureLaborOnly && hasDesktopOwnerConfirmHeader(req.headers);
    const manualHeaderTarget = isOwnerDesktopVerify ? parseManualApiKeySelectionHeader(req) : undefined;
    const result = await verifyApiKeyProviderModels(dataDir, { ...body, providerId: id }, {
      fetchImpl,
      ...(manualHeaderTarget
        ? { manualSelectedTarget: manualHeaderTarget }
        : isOwnerDesktopVerify
          ? { ownerManualVerify: true }
          : {}),
    });
    sendJson(res, result);
    return true;
  }

  return false;
}

export {
  API_KEY_PROVIDER_PRESETS,
  mergeFetchedApiKeyModels,
  normalizeAndValidateProviderBaseUrl,
  parseUpstreamModelsPayload,
  verifyApiKeyProviderModels,
};
