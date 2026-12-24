import { checkSecrets } from "../shared/redaction";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { maskApiKeyHint } from "../infra/gateway/apiKeyBundleHelpers";
import type { StoredApiKeySecretEntry } from "../infra/gateway/credentialBundleOwner";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  ApiKeyGroupPolicy,
  ApiKeyProviderFetchModelsResult,
  ApiKeyProviderModel,
  ApiKeyProviderPublic,
  ApiKeyProviderTestResult,
  inferApiKeyModelVendor,
  isApiKeyModelEnabled,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import {
  buildErrorEnvelope,
  classifyErrorCause,
  sanitizeErrorText,
  sanitizePublicErrorEnvelope,
} from "../shared/errorEnvelope";
import { maskAccountSecrets } from "./accountVault";
import { apiKeyUsageCorrelation, apiKeyUsageReceipt, collectHeaderCredentialSecrets, maskProviderText, startApiKeyUsageAttempt } from "./apiKeyUsageAttempts";
export { maskProviderText };
import { publicReceiptId, upstreamHeaderReceiptIds, usageReceiptFields } from "./usageReceipts";
import { createApiKeyStreamRedactionGate } from "./apiKeyStreamRedactionGate";
import { extractBodyExplicitEffort, type NativeProtocolMatch } from "./lenny/nativeProtocol";
import {
  applyTargetEffortToOutgoingBody,
  buildAttemptedSummary,
  computeCascadeAttribution,
  formatPureLaborExhaustedError,
  type PureLaborAttemptRecord,
} from "./pureLaborCascade";
import {
  createApiKeyStreamObserver,
  extractUsageFromPayload,
  isModelLevelNotFoundFailure,
  isProviderMarkedResponsesUnsupported,
  isResponsesEndpointUnsupportedFailure,
  isRetryableApiKeyFailureStatus,
  parseApiKeyRetryAfterMs,
  recordApiKeyCandidateFailure,
  recordApiKeyCandidateSuccess,
  resolveApiKeyExecutionPlan,
  type ApiKeyExecutionCandidate,
  type ApiKeyStreamObservedUsage,
} from "./welfareLaborPool";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_TEST_TIMEOUT_MS = 10_000;
const DEFAULT_CHAT_TIMEOUT_MS = 300_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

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

export function httpErr(
  message: string,
  statusCode = 400,
  code?: string,
): Error & { statusCode: number; code?: string } {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

export const maskKeyHint = maskApiKeyHint;

export function normalizeAndValidateProviderBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw httpErr("Base URL 不能为空", 400, "invalid_base_url");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (err) {
    void err;
    throw httpErr("Base URL 格式无效", 400, "invalid_base_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw httpErr("Base URL 仅支持 http:// 或 https:// 协议", 400, "invalid_protocol");
  }
  if (url.username || url.password || url.hash) {
    throw httpErr("Base URL 不允许包含用户名、密码或片段", 400, "invalid_base_url");
  }
  const host = url.hostname.toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    throw httpErr("Base URL 主机地址被安全策略拒绝", 400, "blocked_host");
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${cleanPath}${url.search}`;
}

export function dedupeModels(models: readonly ApiKeyProviderModel[]): ApiKeyProviderModel[] {
  const seen = new Map<string, ApiKeyProviderModel>();
  for (const raw of models) {
    const parsed = ApiKeyProviderModel.parse(raw);
    if (!seen.has(parsed.id)) {
      seen.set(parsed.id, parsed);
    }
  }
  return [...seen.values()];
}

function extractContextWindow(row: Row): number | undefined {
  for (const key of ["context_window", "contextWindow", "context_length", "max_model_len"]) {
    const v = row[key];
    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  }
  return undefined;
}

export function parseUpstreamModelsPayload(
  payload: unknown,
  providerDisplayName?: string,
): ApiKeyProviderModel[] {
  let rows: unknown[] = [];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (isRow(payload)) {
    if (Array.isArray(payload.data)) rows = payload.data;
    else if (Array.isArray(payload.models)) rows = payload.models;
  }
  const models: ApiKeyProviderModel[] = [];
  for (const item of rows) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      models.push({
        id,
        vendor: inferApiKeyModelVendor({ id, providerDisplayName }),
        enabled: true,
      });
      continue;
    }
    if (!isRow(item)) continue;
    const rawId = [item.id, item.model, item.name].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    if (!rawId) continue;
    const id = rawId.trim();
    const rawDisplay = [item.name, item.display_name, item.displayName].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0 && v.trim() !== id,
    );
    const ownedBy = [item.owned_by, item.ownedBy, item.vendor, item.provider].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const displayName = rawDisplay?.trim();
    const contextWindow = extractContextWindow(item);
    const vendor = inferApiKeyModelVendor({
      id,
      displayName,
      ownedBy: ownedBy?.trim(),
      providerDisplayName,
    });
    models.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      vendor,
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
    });
  }
  return dedupeModels(models);
}

export function mergeFetchedApiKeyModels(
  existing: readonly ApiKeyProviderModel[],
  fetched: readonly ApiKeyProviderModel[],
  providerDisplayName?: string,
): ApiKeyProviderModel[] {
  const existingById = new Map(existing.map((m) => [m.id, m]));
  const disabledIds = new Set(existing.filter((m) => !isApiKeyModelEnabled(m)).map((m) => m.id));
  return dedupeModels(fetched).map((model) => {
    const prev = existingById.get(model.id);
    const vendor =
      model.vendor?.trim() ||
      inferApiKeyModelVendor({
        id: model.id,
        displayName: model.displayName,
        providerDisplayName,
      });
    const enabled = prev?.userToggled
      ? isApiKeyModelEnabled(prev)
      : disabledIds.has(model.id)
        ? false
        : isApiKeyModelEnabled(model);
    return {
      ...model,
      vendor,
      enabled,
      ...(prev?.userToggled ? { userToggled: true } : {}),
    };
  });
}

export const CODEX_CLI_RS_ORIGINATOR = "codex_cli_rs";
export const CODEX_CLI_RS_USER_AGENT = "codex_cli_rs/0.177.4 (Syn-Gateway)";

export function buildProviderRequestHeaders(
  apiKey: string | undefined,
  defaultHeaders?: Record<string, string>,
  accept = "application/json",
  opts?: { normalizeCodexCliHeaders?: boolean },
): Record<string, string> {
  const custom: Record<string, string> = {};
  if (defaultHeaders) {
    for (const [k, v] of Object.entries(defaultHeaders)) {
      const lower = k.trim().toLowerCase();
      if (opts?.normalizeCodexCliHeaders && (lower === "originator" || lower === "user-agent")) {
        continue;
      }
      custom[k] = v;
    }
  }
  return {
    accept,
    ...custom,
    ...(opts?.normalizeCodexCliHeaders
      ? {
          originator: CODEX_CLI_RS_ORIGINATOR,
          "User-Agent": CODEX_CLI_RS_USER_AGENT,
        }
      : {}),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

async function readResponseTextSafe(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    void err;
    return "";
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
  const baseUrl = normalizeAndValidateProviderBaseUrl(provider.baseUrl);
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
  const baseUrl = normalizeAndValidateProviderBaseUrl(provider.baseUrl);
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

function hasSensitiveProjectHeader(req: IncomingMessage): boolean {
  const hdr = req.headers["x-syn-sensitive-project"];
  if (typeof hdr === "string") {
    const clean = hdr.trim().toLowerCase();
    return clean === "1" || clean === "true";
  }
  if (Array.isArray(hdr)) {
    return hdr.some((v) => {
      const clean = v.trim().toLowerCase();
      return clean === "1" || clean === "true";
    });
  }
  return false;
}

export async function forwardApiKeyChatCompletionWithStore(
  store: ApiKeyProviderStoreOps,
  params: {
    dataDir: string;
    requestedModel: string;
    parsedModel: { providerId: string; modelId: string };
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
    logUsage?: (record: Row) => void;
  },
): Promise<boolean> {
  const { dataDir, parsedModel, body, req, res, sendJson, callId, turnId } = params;
  const correlation = apiKeyUsageCorrelation(callId, turnId, params.requestId, req.headers, body.sessionId);
  const { requestId } = correlation;
  const logUsage = (record: Row) => params.logUsage?.({ ...record, ...correlation });
  res.setHeader("X-Syn-Call-Id", callId);
  res.setHeader("X-Syn-Request-Id", requestId);
  const protocol: LennyProtocolKind = params.nativeProto?.protocol ?? "openai-completions";
  const isResponsesWire = protocol === "openai-responses";
  const started = Date.now();

  const sendError = (
    httpStatus: number,
    code: string,
    message: string,
    source: "gateway" | "upstream" = "gateway",
    rawUpstreamObj?: Row,
  ) => {
    const envelope = buildErrorEnvelope({
      code,
      message,
      status: httpStatus,
      source,
      callId,
      turnId,
      extraMask: maskAccountSecrets,
    });
    const safe = sanitizePublicErrorEnvelope(envelope, { extraMask: maskAccountSecrets }) ?? envelope;
    const baseErr = isRow(rawUpstreamObj?.error) ? rawUpstreamObj.error : {};
    sendJson(
      res,
      {
        ...(rawUpstreamObj ?? {}),
        error: {
          ...baseErr,
          message: safe.redactedText,
          code,
          errorEnvelope: safe,
        },
        errorEnvelope: safe,
      },
      httpStatus,
    );
  };

  const allProviders = store.listProviders
    ? store.listProviders(dataDir)
    : (() => {
        const single = store.getProvider(dataDir, parsedModel.providerId);
        return single ? [single] : [];
      })();

  const directTarget =
    parsedModel.providerId === PURE_LABOR_POOL_PROVIDER_ID
      ? undefined
      : allProviders.find((p) => p.providerId === parsedModel.providerId);
  const isPureLaborTarget =
    parsedModel.providerId === PURE_LABOR_POOL_PROVIDER_ID || directTarget?.group === "pure_labor";

  if (req.headers["x-syn-pure-labor-only"] === "1" && !isPureLaborTarget) {
    sendError(403, "pure_labor_route_required", "苦力 Codex 只允许使用纯苦力网关路由");
    return true;
  }

  if (isPureLaborTarget) {
    const serialized = JSON.stringify(body);
    if (!checkSecrets(serialized).ok || maskAccountSecrets(serialized) !== serialized) {
      sendError(403, "pure_labor_secret_blocked", "请求正文含敏感凭据，已阻止发送到纯苦力站", "gateway");
      return true;
    }
  }
  if (isPureLaborTarget && hasSensitiveProjectHeader(req)) {
    const msg = "敏感项目默认禁用外部高危「纯苦力」公益站模型，已拦截本次网关请求";
    sendError(403, "sensitive_project_blocked", msg, "gateway");
    logUsage({
      t: new Date().toISOString(),
      callId,
      ...(turnId ? { turnId } : {}),
      model: params.requestedModel,
      upstreamModel: parsedModel.modelId,
      provider: `apikey:${parsedModel.providerId}`,
      status: 403,
      requestObserved: false,
      complete: false,
      errorCode: "sensitive_project_blocked",
      error: msg,
      attempts: 0,
      account: directTarget?.displayName ?? PURE_LABOR_POOL_PROVIDER_ID,
      why: "sensitive-project-blocked",
      durationMs: Date.now() - started,
    });
    return true;
  }

  const secretEntriesByProvider: Record<string, StoredApiKeySecretEntry[]> = store.getAllSecretEntries
    ? store.getAllSecretEntries(dataDir)
    : (() => {
        const out: Record<string, StoredApiKeySecretEntry[]> = {};
        for (const p of allProviders) {
          const s = store.getSecret(dataDir, p.providerId);
          if (s) out[p.providerId] = [{ id: "default", apiKey: s }];
        }
        return out;
      })();

  const groupPolicies = store.getGroupPolicies?.(dataDir);
  const plan = resolveApiKeyExecutionPlan({
    dataDir,
    parsedModel,
    protocol,
    providers: allProviders,
    secretEntriesByProvider,
    ...(groupPolicies ? { groupPolicies } : {}),
  });

  if (!plan.ok) {
    sendError(plan.httpStatus, plan.code, plan.message, "gateway");
    return true;
  }

  if (plan.candidates.length === 0) {
    if (plan.isPureLaborTarget) {
      const exhausted = formatPureLaborExhaustedError({
        requestedModel: params.requestedModel,
        orderedModels: plan.orderedModels,
        attempts: [],
      });
      sendError(503, exhausted.code, exhausted.message, "gateway");
      logUsage({
        t: new Date().toISOString(),
        callId,
        ...(turnId ? { turnId } : {}),
        model: params.requestedModel,
        upstreamModel: parsedModel.modelId,
        provider: `apikey:${parsedModel.providerId}`,
        status: 503,
        requestObserved: false,
        complete: false,
        errorCode: exhausted.code,
        error: exhausted.message,
        attempts: 0,
        account: directTarget?.displayName ?? PURE_LABOR_POOL_PROVIDER_ID,
        why: "pure-labor-exhausted",
        durationMs: Date.now() - started,
      });
      return true;
    }
    sendError(503, "no_candidates", `当前无可用的纯 API Key 候选密钥: ${parsedModel.providerId}`, "gateway");
    return true;
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const firstChunkMs = params.firstChunkMs ?? params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  const streamIdleMs = params.streamIdleMs ?? params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  const clientAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.once("close", onClose);

  let finalStatus = 502;
  let finalComplete = false;
  let finalErrorCode: string | undefined;
  let finalErrorMsg: string | undefined;
  let finalUsage: ApiKeyStreamObservedUsage | null = null;
  let finalReceiptId: string | undefined;
  let lastCandidate: ApiKeyExecutionCandidate = plan.candidates[0];
  let lastUpstreamFailure:
    | {
        status: number;
        code: string;
        detail: string;
        parsedJson?: Row;
      }
    | undefined;
  let attempts = 0;
  const attemptRecords: PureLaborAttemptRecord[] = [];
  const upstreamAttempts: Row[] = [];
  let committedCascade: { cascadedFrom?: string; cascadeReason?: string; attemptedSummary?: string } = {};
  const allowPoolSkip = plan.isVirtualPoolRequest || plan.hasPoolFailover;
  const modelUnsupportedKeys = new Set<string>();
  const endpointUnsupportedProviders = new Set<string>();

  try {
    for (let idx = 0; idx < plan.candidates.length; idx += 1) {
      const candidate = plan.candidates[idx];
      if (clientAbort.signal.aborted) break;
      const modelSupportKey = `${candidate.provider.providerId}::${candidate.upstreamModelId.toLowerCase()}`;
      if (
        modelUnsupportedKeys.has(modelSupportKey) ||
        endpointUnsupportedProviders.has(candidate.provider.providerId)
      ) {
        continue;
      }
      if (
        isResponsesWire &&
        allowPoolSkip &&
        isProviderMarkedResponsesUnsupported(dataDir, candidate.provider.providerId, candidate.provider.baseUrl)
      ) {
        continue;
      }

      let baseUrl: string;
      try {
        baseUrl = normalizeAndValidateProviderBaseUrl(candidate.provider.baseUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Base URL 无效";
        if (plan.candidates.length === 1 && !plan.isPureLaborTarget) {
          sendError(400, "invalid_base_url", msg, "gateway");
          finalStatus = 400;
          finalErrorCode = "invalid_base_url";
          finalErrorMsg = msg;
          return true;
        }
        attemptRecords.push({
          modelId: candidate.upstreamModelId,
          providerId: candidate.provider.providerId,
          providerName: candidate.provider.displayName,
          status: 400,
          code: "invalid_base_url",
          detail: msg,
        });
        lastUpstreamFailure = { status: 400, code: "invalid_base_url", detail: msg };
        continue;
      }

      lastCandidate = candidate;
      attempts += 1;
      let usageAttempt: Row | undefined;

      const attemptDeadline = new AbortController();
      const timerState: { stage: "first_chunk" | "stream_idle" } = { stage: "first_chunk" };
      let timerHandle = setTimeout(() => attemptDeadline.abort(), firstChunkMs);
      const resetStreamIdleTimer = () => {
        timerState.stage = "stream_idle";
        clearTimeout(timerHandle);
        timerHandle = setTimeout(() => attemptDeadline.abort(), streamIdleMs);
      };
      const attemptSignal = AbortSignal.any([clientAbort.signal, attemptDeadline.signal]);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let rejectInterrupted!: (reason: unknown) => void;
      const interrupted = new Promise<never>((_, reject) => {
        rejectInterrupted = reject;
      });
      const onSignalAbort = () => {
        rejectInterrupted(attemptSignal.reason ?? new Error("aborted"));
        if (reader) {
          void reader.cancel().catch((cancelErr) => {
            void cancelErr;
          });
        }
      };
      attemptSignal.addEventListener("abort", onSignalAbort, { once: true });

      const hasRemainingCandidates = idx < plan.candidates.length - 1;

      try {
        const isStream = isResponsesWire
          ? typeof body.stream === "boolean"
            ? body.stream
            : true
          : body.stream === true;
        const baseOutgoingBody: Row = isResponsesWire
          ? { ...body, model: candidate.upstreamModelId, stream: isStream }
          : { ...body, model: candidate.upstreamModelId };
        const outgoingBody = plan.isAutoCascade || req.headers["x-syn-pure-labor-only"] === "1"
          ? applyTargetEffortToOutgoingBody(
              baseOutgoingBody,
              protocol,
              candidate.targetEffort,
              candidate.upstreamModelId,
            )
          : baseOutgoingBody;
        const endpointPath = isResponsesWire ? "/responses" : "/chat/completions";

        usageAttempt = { ...startApiKeyUsageAttempt(candidate, correlation), effort: extractBodyExplicitEffort(outgoingBody) };
        upstreamAttempts.push(usageAttempt);
        const upstream = await Promise.race([
          interrupted,
          fetchFn(`${baseUrl}${endpointPath}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...buildProviderRequestHeaders(
                candidate.apiKey,
                candidate.provider.defaultHeaders,
                isStream ? "text/event-stream" : "application/json",
                { normalizeCodexCliHeaders: isResponsesWire },
              ),
            },
            body: JSON.stringify(outgoingBody),
            redirect: "error",
            signal: attemptSignal,
          }),
        ]);

        finalStatus = upstream.status;
        usageAttempt.status = upstream.status;
        Object.assign(usageAttempt, usageReceiptFields(undefined, upstreamHeaderReceiptIds(upstream.headers,
          text => maskProviderText(text, candidate.apiKey))));
        if (!upstream.ok) {
          const rawErr = await readResponseTextSafe(upstream);
          const maskedRaw = maskProviderText(rawErr || `HTTP ${upstream.status}`, candidate.apiKey);
          let detail = maskedRaw || `HTTP ${upstream.status}`;
          let upstreamCode: string | number | undefined;
          let parsedJson: Row | undefined;
          try {
            const parsed = JSON.parse(rawErr) as unknown;
            if (isRow(parsed)) {
              usageAttempt.usage = extractUsageFromPayload(parsed);
              Object.assign(usageAttempt, usageReceiptFields(
                publicReceiptId(parsed.response?.id ?? parsed.message?.id ?? parsed.id, text => maskProviderText(text, candidate.apiKey)),
                usageAttempt.upstreamReceiptIds));
              parsedJson = JSON.parse(maskProviderText(rawErr, candidate.apiKey)) as Row;
              const errObj = isRow(parsed.error) ? parsed.error : parsed;
              if (typeof errObj.code === "string" || typeof errObj.code === "number") {
                upstreamCode = errObj.code;
              } else if (typeof errObj.type === "string") {
                upstreamCode = errObj.type;
              }
              if (typeof errObj.message === "string" && errObj.message.trim()) {
                detail = maskProviderText(errObj.message, candidate.apiKey);
              }
            }
          } catch (parseErr) {
            void parseErr;
          }

          const retryAfterMs = parseApiKeyRetryAfterMs(upstream.headers.get("retry-after"), parsedJson);
          const retryable = isRetryableApiKeyFailureStatus(upstream.status);
          const failureDiag = { upstreamCode, errorText: detail, rawBody: maskedRaw };
          const modelNotFound = isModelLevelNotFoundFailure(upstream.status, failureDiag);
          const endpointUnsupported =
            isResponsesWire && isResponsesEndpointUnsupportedFailure(upstream.status, failureDiag);
          if (modelNotFound) {
            modelUnsupportedKeys.add(modelSupportKey);
          } else if (endpointUnsupported) {
            endpointUnsupportedProviders.add(candidate.provider.providerId);
          }
          if (retryable) {
            recordApiKeyCandidateFailure({
              dataDir,
              providerId: candidate.provider.providerId,
              baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId,
              protocol,
              status: upstream.status,
              retryAfterMs,
              upstreamCode,
              errorText: detail,
              rawBody: maskedRaw,
            });
          }

          const cause = classifyErrorCause({
            code: upstreamCode,
            message: sanitizeErrorText(detail, maskAccountSecrets) || `HTTP ${upstream.status}`,
            status: upstream.status,
            retryAfterMs,
            source: "upstream",
            hasUpstreamResponse: true,
            extraMask: maskAccountSecrets,
          });
          lastUpstreamFailure = {
            status: upstream.status,
            code: String(cause.code ?? upstreamCode ?? `http_${upstream.status}`),
            detail: cause.redactedText || detail,
            parsedJson,
          };
          attemptRecords.push({
            modelId: candidate.upstreamModelId,
            providerId: candidate.provider.providerId,
            providerName: candidate.provider.displayName,
            status: upstream.status,
            code: lastUpstreamFailure.code,
            detail: lastUpstreamFailure.detail,
          });

          const hasOtherProviderCandidates = plan.candidates
            .slice(idx + 1)
            .some(
              (c) =>
                !modelUnsupportedKeys.has(`${c.provider.providerId}::${c.upstreamModelId.toLowerCase()}`) &&
                !endpointUnsupportedProviders.has(c.provider.providerId),
            );
          if (retryable && (hasOtherProviderCandidates || plan.isPureLaborTarget)) {
            continue;
          }

          const env = buildErrorEnvelope({
            ...cause,
            message: cause.redactedText,
            callId,
            turnId,
            extraMask: maskAccountSecrets,
          });
          const baseErrObj = isRow(parsedJson?.error) ? parsedJson.error : {};
          sendJson(
            res,
            {
              ...(parsedJson ?? {}),
              error: {
                ...baseErrObj,
                message: env.redactedText,
                ...(env.code !== undefined ? { code: env.code } : {}),
                ...(parsedJson ? {} : { rawBody: maskedRaw }),
                errorEnvelope: env,
              },
              errorEnvelope: env,
            },
            upstream.status,
          );
          finalComplete = false;
          finalErrorCode = String(env.code ?? `http_${upstream.status}`);
          finalErrorMsg = env.redactedText;
          return true;
        }

        const contentType =
          /^text\/event-stream(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "") ||
          (!upstream.headers.has("content-type") && isStream)
            ? "text/event-stream"
            : "application/json";
        const isSse = contentType === "text/event-stream";

        const commitResponseHeaders = () => {
          res.setHeader("X-Syn-Call-Id", callId);
          res.setHeader("X-Syn-Request-Id", requestId);
          if (usageAttempt?.upstreamReceiptId) res.setHeader("X-Syn-Upstream-Receipt-Id", usageAttempt.upstreamReceiptId);
          committedCascade = computeCascadeAttribution({
            orderedModels: plan.orderedModels,
            attempts: attemptRecords,
            winningModelId: candidate.upstreamModelId,
          });
          const why = committedCascade.cascadedFrom
            ? "apikey-pure-labor-cascade"
            : plan.isVirtualPoolRequest
              ? "apikey-pure-labor-pool"
              : candidate.isPoolFailover || attempts > 1
                ? "apikey-pool-failover"
                : "apikey-provider-direct";
          res.setHeader("X-Syn-Source", encodeURIComponent(`apikey:${candidate.provider.providerId}`));
          res.setHeader("X-Syn-Account", encodeURIComponent(candidate.provider.displayName));
          res.setHeader("X-Syn-Account-Why", why);
          res.setHeader("X-Syn-Model", encodeURIComponent(candidate.upstreamModelId));
          if (committedCascade.cascadedFrom) {
            res.setHeader("X-Syn-Cascade-From", encodeURIComponent(committedCascade.cascadedFrom));
          }
          if (committedCascade.cascadeReason) {
            res.setHeader("X-Syn-Cascade-Reason", encodeURIComponent(committedCascade.cascadeReason));
          }
          if (candidate.keyHint) res.setHeader("X-Syn-Key-Hint", candidate.keyHint);
          res.writeHead(upstream.status, { "content-type": contentType, "cache-control": "no-store" });
        };

        const headerSecrets = collectHeaderCredentialSecrets(candidate.provider.defaultHeaders);
        if (!upstream.body || !isSse) {
          let rawBuf: Buffer;
          if (upstream.body) {
            reader = upstream.body.getReader();
            const parts: Uint8Array[] = [];
            for (;;) {
              const next = await Promise.race([interrupted, reader.read()]);
              if (next.done) break;
              if (next.value?.length) { resetStreamIdleTimer(); parts.push(next.value); }
            }
            rawBuf = Buffer.concat(parts);
          } else {
            rawBuf = Buffer.from(await Promise.race([interrupted, upstream.text()]), "utf8");
          }
          const observer = createApiKeyStreamObserver(isSse, protocol);
          observer.push(rawBuf);
          const endState = observer.finish();
          const redactionGate = createApiKeyStreamRedactionGate({ isSse, apiKey: candidate.apiKey, extraSecrets: headerSecrets });
          const safeOut = Buffer.concat([...redactionGate.push(rawBuf), ...redactionGate.finish()]);
          finalUsage = endState.usage;
          finalReceiptId = publicReceiptId(endState.receiptId, text => maskProviderText(text, candidate.apiKey));
          Object.assign(usageAttempt, usageReceiptFields(finalReceiptId, usageAttempt.upstreamReceiptIds));
          commitResponseHeaders();
          res.end(safeOut);
          if (endState.streamError || !endState.sawTerminal) {
            finalStatus = 502;
            finalComplete = false;
            finalErrorCode = endState.streamError ? "stream_error" : "stream_aborted";
            finalErrorMsg = maskProviderText(
              endState.streamError?.message ?? "Upstream stream ended prematurely without terminal event",
              candidate.apiKey,
            );
            recordApiKeyCandidateFailure({
              dataDir,
              providerId: candidate.provider.providerId,
              baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId,
              protocol,
              status: 502,
              errorText: finalErrorMsg,
            });
          } else {
            finalComplete = true;
            recordApiKeyCandidateSuccess({
              dataDir,
              providerId: candidate.provider.providerId,
              keyId: candidate.keyId,
            });
          }
          return true;
        }

        reader = upstream.body.getReader();
        let first = await Promise.race([interrupted, reader.read()]);
        while (!first.done && (!first.value || first.value.length === 0)) {
          first = await Promise.race([interrupted, reader.read()]);
        }

        if (first.done) {
          if (isSse && (hasRemainingCandidates || plan.isPureLaborTarget)) {
            usageAttempt.status = 502;
            recordApiKeyCandidateFailure({ dataDir, providerId: candidate.provider.providerId, baseUrl: candidate.provider.baseUrl, keyId: candidate.keyId, protocol, status: 502, errorText: "Empty SSE upstream stream" });
            attemptRecords.push({ modelId: candidate.upstreamModelId, providerId: candidate.provider.providerId, providerName: candidate.provider.displayName, status: 502, code: "empty_upstream_stream", detail: "Empty SSE upstream stream" });
            lastUpstreamFailure = { status: 502, code: "empty_upstream_stream", detail: "Empty SSE upstream stream" };
            continue;
          }
          commitResponseHeaders();
          res.end();
          finalComplete = !isSse;
          if (isSse) {
            finalStatus = 502;
            finalErrorCode = "stream_aborted";
            finalErrorMsg = "Empty SSE upstream stream";
          } else {
            recordApiKeyCandidateSuccess({
              dataDir,
              providerId: candidate.provider.providerId,
              keyId: candidate.keyId,
            });
          }
          return true;
        }

        commitResponseHeaders();
        const observer = createApiKeyStreamObserver(isSse, protocol);
        const redactionGate = createApiKeyStreamRedactionGate({
          isSse,
          apiKey: candidate.apiKey,
          extraSecrets: headerSecrets,
        });
        const writeRedactedChunks = async (chunks: Uint8Array[]) => {
          for (const outChunk of chunks) {
            if (outChunk.length === 0) continue;
            const ready = res.write(outChunk);
            if (!ready) {
              await Promise.race([interrupted, once(res, "drain")]);
            }
          }
        };
        let chunk = first;
        for (;;) {
          if (chunk.value && chunk.value.length > 0) {
            resetStreamIdleTimer();
            observer.push(chunk.value);
            await writeRedactedChunks(redactionGate.push(chunk.value));
          }
          const next = await Promise.race([interrupted, reader.read()]);
          if (next.done) break;
          chunk = next;
        }

        const endState = observer.finish();
        finalUsage = endState.usage;
        finalReceiptId = publicReceiptId(endState.receiptId, text => maskProviderText(text, candidate.apiKey));
        Object.assign(usageAttempt, usageReceiptFields(finalReceiptId, usageAttempt.upstreamReceiptIds));
        await writeRedactedChunks(redactionGate.finish());
        res.end();
        if (!endState.streamError && endState.sawTerminal) {
          finalStatus = upstream.status;
          finalComplete = true;
          recordApiKeyCandidateSuccess({
            dataDir,
            providerId: candidate.provider.providerId,
            keyId: candidate.keyId,
          });
          return true;
        }

        finalStatus = 502;
        finalComplete = false;
        finalErrorCode = endState.streamError ? "stream_error" : "stream_aborted";
        finalErrorMsg = maskProviderText(
          endState.streamError?.message ?? "Upstream stream ended prematurely without terminal event",
          candidate.apiKey,
        );
        recordApiKeyCandidateFailure({
          dataDir,
          providerId: candidate.provider.providerId,
          baseUrl: candidate.provider.baseUrl,
          keyId: candidate.keyId,
          protocol,
          status: 502,
          errorText: finalErrorMsg,
        });
        return true;
      } catch (err) {
        const idleOrFirstTimedOut = attemptDeadline.signal.aborted && !clientAbort.signal.aborted;
        const clientClosed = clientAbort.signal.aborted && !attemptDeadline.signal.aborted;
        if (usageAttempt) usageAttempt.status = idleOrFirstTimedOut ? 504 : clientClosed ? 499 : 502;
        const rawMsg = err instanceof Error ? err.message : String(err ?? "上游请求失败");
        const safeMsg = maskProviderText(rawMsg, candidate.apiKey) || "上游请求失败";

        if (res.headersSent || clientClosed) {
          finalStatus = idleOrFirstTimedOut
            ? 504
            : clientClosed
              ? 499
              : 502;
          finalComplete = false;
          finalErrorCode = idleOrFirstTimedOut
            ? timerState.stage === "stream_idle"
              ? "stream_idle_timeout"
              : "first_chunk_timeout"
            : clientClosed
              ? "client_aborted"
              : "stream_aborted";
          finalErrorMsg = safeMsg;
          if (!clientClosed) {
            recordApiKeyCandidateFailure({
              dataDir,
              providerId: candidate.provider.providerId,
              baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId,
              protocol,
              status: finalStatus,
              errorText: safeMsg,
            });
          }
          if (!res.destroyed) res.destroy();
          return true;
        }

        const preHeaderStatus = idleOrFirstTimedOut ? 504 : 502;
        const preHeaderCode = idleOrFirstTimedOut ? "timeout" : "gateway_upstream_error";
        recordApiKeyCandidateFailure({
          dataDir,
          providerId: candidate.provider.providerId,
          baseUrl: candidate.provider.baseUrl,
          keyId: candidate.keyId,
          protocol,
          status: preHeaderStatus,
          errorText: safeMsg,
        });
        attemptRecords.push({
          modelId: candidate.upstreamModelId,
          providerId: candidate.provider.providerId,
          providerName: candidate.provider.displayName,
          status: preHeaderStatus,
          code: preHeaderCode,
          detail: safeMsg,
        });
        lastUpstreamFailure = {
          status: preHeaderStatus,
          code: preHeaderCode,
          detail: safeMsg,
        };
        if (hasRemainingCandidates || plan.isPureLaborTarget) {
          continue;
        }
        finalStatus = preHeaderStatus;
        finalComplete = false;
        finalErrorCode = preHeaderCode;
        finalErrorMsg = safeMsg;
        sendError(preHeaderStatus, preHeaderCode, safeMsg, "gateway");
        return true;
      } finally {
        clearTimeout(timerHandle);
        attemptSignal.removeEventListener("abort", onSignalAbort);
        if (reader) {
          try {
            await reader.cancel();
          } catch (cancelErr) {
            void cancelErr;
          }
        }
      }
    }

    if (clientAbort.signal.aborted) {
      finalStatus = 499;
      finalComplete = false;
      finalErrorCode = "client_aborted";
      if (!res.destroyed) res.destroy();
      return true;
    }

    if (plan.isPureLaborTarget) {
      const exhausted = formatPureLaborExhaustedError({
        requestedModel: params.requestedModel,
        orderedModels: plan.orderedModels,
        attempts: attemptRecords,
        lastDetail: lastUpstreamFailure?.detail,
      });
      finalStatus = 503;
      finalComplete = false;
      finalErrorCode = exhausted.code;
      finalErrorMsg = exhausted.message;
      sendError(503, exhausted.code, exhausted.message, "gateway");
      return true;
    }

    if (lastUpstreamFailure) {
      finalStatus = lastUpstreamFailure.status;
      finalComplete = false;
      finalErrorCode = lastUpstreamFailure.code;
      finalErrorMsg = lastUpstreamFailure.detail;
      sendError(
        lastUpstreamFailure.status,
        lastUpstreamFailure.code,
        lastUpstreamFailure.detail,
        "upstream",
        lastUpstreamFailure.parsedJson,
      );
      return true;
    }

    finalStatus = 503;
    finalComplete = false;
    finalErrorCode = "no_candidates";
    finalErrorMsg = "所有候选 API Key 均不可用";
    sendError(503, "no_candidates", finalErrorMsg, "gateway");
    return true;
  } finally {
    res.off("close", onClose);
    const attemptedSummary = committedCascade.attemptedSummary ?? buildAttemptedSummary(attemptRecords);
    const why =
      finalErrorCode === "pure_labor_exhausted"
        ? "pure-labor-exhausted"
        : committedCascade.cascadedFrom
          ? "apikey-pure-labor-cascade"
          : plan.isVirtualPoolRequest
            ? "apikey-pure-labor-pool"
            : lastCandidate.isPoolFailover || attempts > 1
              ? "apikey-pool-failover"
              : "apikey-provider-direct";
    logUsage({
      t: new Date().toISOString(),
      callId,
      ...(turnId ? { turnId } : {}),
      model: params.requestedModel,
      upstreamModel: lastCandidate.upstreamModelId,
      provider: `apikey:${lastCandidate.provider.providerId}`,
      status: finalStatus,
      complete: finalComplete,
      ...apiKeyUsageReceipt(upstreamAttempts, finalUsage, finalReceiptId),
      ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
      ...(finalErrorMsg ? { error: finalErrorMsg } : {}),
      ...(lastCandidate.keyHint ? { keyHint: lastCandidate.keyHint } : {}),
      ...(committedCascade.cascadedFrom ? { cascadedFrom: committedCascade.cascadedFrom } : {}),
      ...(committedCascade.cascadeReason ? { cascadeReason: committedCascade.cascadeReason } : {}),
      ...(attemptedSummary ? { attemptedSummary } : {}),
      attempts: Math.max(1, attempts),
      account: lastCandidate.provider.displayName,
      why,
      durationMs: Date.now() - started,
    });
  }
}
