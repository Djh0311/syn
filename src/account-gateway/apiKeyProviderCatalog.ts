import { isRow } from "../infra/gateway/storage";
import type { StoredApiKeySecretEntry } from "../infra/gateway/credentialBundleOwner";
import { ApiKeyGroupPolicy, ApiKeyProviderFetchModelsResult, ApiKeyProviderModel, ApiKeyProviderPublic, ApiKeyProviderTestResult } from "../shared/contracts/apiKeyProviders";
import { buildProviderRequestHeaders, httpErr, mergeFetchedApiKeyModels, normalizeAndValidateProviderBaseUrl, parseUpstreamModelsPayload as parseCatalog } from "./apiKeyProviderProxyHelpers";
import { isBlockedWelfareHost, readGatewayBillingPolicy } from "./paidBillingGate";
import { maskProviderText } from "./apiKeyUsageAttempts";
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_TEST_TIMEOUT_MS = 10_000;

// The legacy parser infers free from two zeros even if the upstream explicitly denies it.
export function parseUpstreamModelsPayload(payload: unknown, providerDisplayName?: string): ApiKeyProviderModel[] {
  const models = parseCatalog(payload, providerDisplayName);
  const rows = Array.isArray(payload) ? payload : isRow(payload)
    ? (Array.isArray(payload.data) ? payload.data : payload.models) : undefined;
  if (!Array.isArray(rows)) return models;
  const metered = new Set<string>();
  for (const row of rows) {
    if (!isRow(row) || !isRow(row.pricing) || row.pricing.isFree !== false) continue;
    const id = [row.id, row.model, row.name].find(value => typeof value === "string" && value.trim());
    if (typeof id === "string") metered.add(id.trim());
  }
  for (const model of models) {
    if (metered.has(model.id)) model.pricing = { ...model.pricing, isFree: false };
  }
  return models;
}

function checkedCatalogUrl(dataDir: string, raw: string) {
  const baseUrl = normalizeAndValidateProviderBaseUrl(raw);
  if (isBlockedWelfareHost(new URL(baseUrl).hostname, readGatewayBillingPolicy(dataDir))) {
    throw httpErr("目标主机已被 blockedWelfareHosts 禁止访问", 403, "blocked_host");
  }
  return baseUrl;
}

export interface ApiKeyProviderStoreOps {
  getProvider: (dataDir: string, providerId: string) => ApiKeyProviderPublic | undefined;
  getSecret: (dataDir: string, providerId: string) => string | undefined;
  listProviders?: (dataDir: string) => ApiKeyProviderPublic[];
  getAllSecretEntries?: (dataDir: string) => Record<string, StoredApiKeySecretEntry[]>;
  getGroupPolicies?: (dataDir: string) => Record<string, ApiKeyGroupPolicy>;
  recordFetchState: (
    dataDir: string,
    providerId: string,
    patch: { models?: ApiKeyProviderModel[]; lastFetchedAt?: string; lastError?: string | null },
  ) => ApiKeyProviderPublic;
}

export async function readResponseTextSafe(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    void err;
    return "";
  }
}

/**
 * Reads a non-2xx upstream error body while observing caller cancellation (`signal`).
 * Throws immediately when `signal` aborts so callers attribute cancellation instead of penalizing stations.
 */
export async function readUpstreamErrorBody(
  response: Response,
  signal?: AbortSignal,
  maxBytes = 256 * 1024,
): Promise<string> {
  if (signal?.aborted) {
    void response.body?.cancel().catch((err) => console.debug("[apiKeyProviderCatalog] cancel ignored:", err));
    throw signal.reason ?? new Error("client_aborted");
  }
  if (!signal) return readResponseTextSafe(response);
  let onAbort!: () => void;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void (reader ? reader.cancel() : response.body?.cancel())?.catch((err) => console.debug("[apiKeyProviderCatalog] abort cancel ignored:", err));
      reject(signal.reason ?? new Error("client_aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.then(undefined, () => undefined);
  try {
    if (response.body) {
      reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        if (signal.aborted) throw signal.reason ?? new Error("client_aborted");
        const next = await Promise.race([aborted, reader.read()]);
        if (signal.aborted) throw signal.reason ?? new Error("client_aborted");
        if (next.done) break;
        if (!next.value?.length) continue;
        const remaining = maxBytes - total;
        if (remaining <= 0) break;
        const slice = next.value.length > remaining ? next.value.subarray(0, remaining) : next.value;
        chunks.push(Buffer.from(slice));
        total += slice.length;
        if (total >= maxBytes) break;
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    const text = await Promise.race([aborted, response.text()]);
    if (signal.aborted) throw signal.reason ?? new Error("client_aborted");
    return text;
  } catch (err) {
    if (signal.aborted) throw signal.reason ?? err;
    return "";
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader?.cancel().catch((err) => console.debug("[apiKeyProviderCatalog] cleanup cancel ignored:", err));
  }
}

async function readResponseJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (err) {
    void err;
    return null;
  }
}

export async function fetchApiKeyProviderModelsWithStore(
  store: ApiKeyProviderStoreOps,
  dataDir: string,
  providerId: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ApiKeyProviderFetchModelsResult> {
  const normId = providerId.trim().toLowerCase();
  const provider = store.getProvider(dataDir, normId);
  if (!provider) throw httpErr(`未找到 API Key 渠道: ${normId}`, 404, "provider_not_found");
  const baseUrl = checkedCatalogUrl(dataDir, provider.baseUrl);
  const apiKey = store.getSecret(dataDir, normId);
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  try {
    const response = await fetchFn(`${baseUrl}/models`, {
      method: "GET",
      headers: buildProviderRequestHeaders(apiKey, provider.defaultHeaders),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const bodyText = await readResponseTextSafe(response);
      const safeErr = maskProviderText(bodyText || `HTTP ${response.status}`, apiKey) || `HTTP ${response.status}`;
      store.recordFetchState(dataDir, normId, { lastError: safeErr });
      throw httpErr(
        `拉取模型列表失败 (HTTP ${response.status}): ${safeErr}`,
        response.status >= 400 && response.status < 600 ? response.status : 502,
        "upstream_models_error",
      );
    }
    const payload = await response.json();
    const parsedModels = parseUpstreamModelsPayload(payload, provider.displayName);
    const models = mergeFetchedApiKeyModels(provider.models, parsedModels, provider.displayName);
    const updated = store.recordFetchState(dataDir, normId, {
      models,
      lastFetchedAt: new Date().toISOString(),
      lastError: null,
    });
    return ApiKeyProviderFetchModelsResult.parse({
      provider: updated,
      fetchedCount: updated.models.length,
      models: updated.models,
    });
  } catch (err) {
    if (err instanceof Error && typeof (err as { statusCode?: unknown }).statusCode === "number") {
      throw err;
    }
    const msg =
      maskProviderText(err instanceof Error ? err.message : String(err ?? "拉取失败"), apiKey) ||
      "网络请求失败";
    store.recordFetchState(dataDir, normId, { lastError: msg });
    throw httpErr(`拉取模型列表失败: ${msg}`, 502, "upstream_models_error");
  }
}

export async function testApiKeyProviderConnectionWithStore(
  store: ApiKeyProviderStoreOps,
  dataDir: string,
  providerId: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ApiKeyProviderTestResult> {
  const normId = providerId.trim().toLowerCase();
  const provider = store.getProvider(dataDir, normId);
  if (!provider) throw httpErr(`未找到 API Key 渠道: ${normId}`, 404, "provider_not_found");
  const baseUrl = checkedCatalogUrl(dataDir, provider.baseUrl);
  const apiKey = store.getSecret(dataDir, normId);
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const started = Date.now();

  try {
    const response = await fetchFn(`${baseUrl}/models`, {
      method: "GET",
      headers: buildProviderRequestHeaders(apiKey, provider.defaultHeaders),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, Date.now() - started);
    if (!response.ok) {
      const text = await readResponseTextSafe(response);
      const safeMsg = maskProviderText(text || `HTTP ${response.status}`, apiKey) || `HTTP ${response.status}`;
      store.recordFetchState(dataDir, normId, { lastError: safeMsg });
      return ApiKeyProviderTestResult.parse({
        ok: false,
        providerId: normId,
        latencyMs,
        statusCode: response.status,
        message: `连接失败 (HTTP ${response.status}): ${safeMsg}`,
      });
    }
    const payload = await readResponseJsonSafe(response);
    const parsedModels = payload ? parseUpstreamModelsPayload(payload, provider.displayName) : [];
    const mergedModels =
      parsedModels.length > 0
        ? mergeFetchedApiKeyModels(provider.models, parsedModels, provider.displayName)
        : [];
    const updated =
      mergedModels.length > 0
        ? store.recordFetchState(dataDir, normId, {
            models: mergedModels,
            lastFetchedAt: new Date().toISOString(),
            lastError: null,
          })
        : store.recordFetchState(dataDir, normId, { lastError: null });
    const finalModels = mergedModels.length > 0 ? updated.models : [];
    return ApiKeyProviderTestResult.parse({
      ok: true,
      providerId: normId,
      latencyMs,
      modelCount: finalModels.length,
      statusCode: response.status,
      message: `连接成功 (${latencyMs}ms，发现 ${finalModels.length} 个模型)`,
      models: finalModels,
      provider: updated,
    });
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - started);
    const safeMsg =
      maskProviderText(err instanceof Error ? err.message : String(err ?? "连接失败"), apiKey) || "连接失败";
    store.recordFetchState(dataDir, normId, { lastError: safeMsg });
    return ApiKeyProviderTestResult.parse({
      ok: false,
      providerId: normId,
      latencyMs,
      message: `连接失败: ${safeMsg}`,
    });
  }
}

