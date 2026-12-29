import { randomUUID } from "node:crypto";
import { checkSecrets } from "../shared/redaction";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StoredApiKeySecretEntry } from "../infra/gateway/credentialBundleOwner";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  API_KEY_PAID_CONSENT_REQUIRED,
  ApiKeyGroupPolicy,
  ApiKeyProviderFetchModelsResult,
  ApiKeyProviderModel,
  ApiKeyProviderPublic,
  ApiKeyProviderTestResult,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import {
  buildProviderRequestHeaders, httpErr, mergeFetchedApiKeyModels, normalizeAndValidateProviderBaseUrl,
  parseUpstreamModelsPayload as parseCatalog,
} from "./apiKeyProviderProxyHelpers";
export {
  buildProviderRequestHeaders, CODEX_CLI_RS_ORIGINATOR, CODEX_CLI_RS_USER_AGENT, dedupeModels,
  httpErr, maskKeyHint, mergeFetchedApiKeyModels, normalizeAndValidateProviderBaseUrl,
} from "./apiKeyProviderProxyHelpers";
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
import {
  assertCandidatePaidAllowed, isBlockedWelfareHost, readGatewayBillingPolicy,
  parseManualApiKeySelectionHeader,
  type CandidateBillingPolicyResult,
  type ManualSelectedApiKeyTarget,
} from "./paidBillingGate";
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
    explicitPaidConsent?: boolean;
    manualSelectedTarget?: ManualSelectedApiKeyTarget;
    logUsage?: (record: Row) => void;
  },
): Promise<boolean> {
  const { dataDir, parsedModel, body, req, res, sendJson, callId, turnId } = params;
  const correlation = {
    gatewayExecutionId: randomUUID(),
    ...apiKeyUsageCorrelation(callId, turnId, params.requestId, req.headers, body.sessionId),
  };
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
    const msg = "苦力 Codex 只允许使用纯苦力网关路由";
    sendError(403, "pure_labor_route_required", msg);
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
      errorCode: "pure_labor_route_required",
      error: msg,
      attempts: 0,
      account: directTarget?.displayName ?? parsedModel.providerId,
      why: "pure-labor-route-required",
      durationMs: Date.now() - started,
    });
    return true;
  }

  if (isPureLaborTarget) {
    const serialized = JSON.stringify(body);
    if (!checkSecrets(serialized).ok || maskAccountSecrets(serialized) !== serialized) {
      const msg = "请求正文含敏感凭据，已阻止发送到纯苦力站";
      sendError(403, "pure_labor_secret_blocked", msg, "gateway");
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
        errorCode: "pure_labor_secret_blocked",
        error: msg,
        attempts: 0,
        account: directTarget?.displayName ?? PURE_LABOR_POOL_PROVIDER_ID,
        why: "pure-labor-secret-blocked",
        durationMs: Date.now() - started,
      });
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

  const manualSelectedTarget =
    parsedModel.providerId === PURE_LABOR_POOL_PROVIDER_ID
      ? undefined
      : (params.manualSelectedTarget ?? parseManualApiKeySelectionHeader(req));
  const preferredKeyId =
    manualSelectedTarget?.keyId &&
    manualSelectedTarget.providerId.trim().toLowerCase() === parsedModel.providerId
      ? manualSelectedTarget.keyId
      : undefined;

  const groupPolicies = store.getGroupPolicies?.(dataDir);
  const plan = resolveApiKeyExecutionPlan({
    dataDir,
    parsedModel,
    protocol,
    explicitPaidConsent: params.explicitPaidConsent,
    providers: allProviders,
    secretEntriesByProvider,
    ...(groupPolicies ? { groupPolicies } : {}),
    ...(preferredKeyId ? { preferredKeyId } : {}),
  });

  if (!plan.ok) {
    sendError(plan.httpStatus, plan.code, plan.message, "gateway");
    logUsage({
      t: new Date().toISOString(),
      callId,
      ...(turnId ? { turnId } : {}),
      model: params.requestedModel,
      upstreamModel: parsedModel.modelId,
      provider: `apikey:${parsedModel.providerId}`,
      status: plan.httpStatus,
      requestObserved: false,
      complete: false,
      errorCode: plan.code,
      error: plan.message,
      attempts: 0,
      account: directTarget?.displayName ?? parsedModel.providerId,
      why: "gateway-preflight",
      durationMs: Date.now() - started,
    });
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
    const msg = `当前无可用的纯 API Key 候选密钥: ${parsedModel.providerId}`;
    sendError(503, "no_candidates", msg, "gateway");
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
      errorCode: "no_candidates",
      error: msg,
      attempts: 0,
      account: directTarget?.displayName ?? parsedModel.providerId,
      why: "no-candidates",
      durationMs: Date.now() - started,
    });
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
  let lastObservedCandidate: ApiKeyExecutionCandidate | undefined;
  let paidBlockedError: { message: string; candidate: ApiKeyExecutionCandidate } | undefined;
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

      let billingDecision: CandidateBillingPolicyResult;
      try {
        billingDecision = assertCandidatePaidAllowed({
          provider: candidate.provider,
          upstreamModelId: candidate.upstreamModelId,
          apiKey: candidate.apiKey,
          keyId: candidate.keyId,
          ...(params.explicitPaidConsent === true ? { explicitPaidConsent: true } : {}),
          ...(manualSelectedTarget ? { manualSelectedTarget } : {}),
          isFallbackCandidate: idx > 0 || candidate.isPoolFailover,
          isAutoRouted: Boolean(
            plan.isVirtualPoolRequest || plan.isAutoCascade || candidate.isPoolFailover,
          ),
        }, { billingPolicy: readGatewayBillingPolicy(dataDir) });
      } catch (paidErr) {
        const msg = paidErr instanceof Error ? paidErr.message : "未获显式付费许可，已拦截按量付费请求";
        paidBlockedError = { message: msg, candidate };
        if (idx < plan.candidates.length - 1) {
          continue;
        }
        break;
      }
      lastCandidate = candidate;

      attempts += 1;
      let usageAttempt: Row | undefined;
      let activeObserver: ReturnType<typeof createApiKeyStreamObserver> | undefined;
      let observerFinished = false;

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

        usageAttempt = { ...startApiKeyUsageAttempt(candidate, correlation, billingDecision), effort: extractBodyExplicitEffort(outgoingBody) };
        upstreamAttempts.push(usageAttempt);
        lastObservedCandidate = candidate;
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
        activeObserver = observer;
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

        observerFinished = true;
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
        if (activeObserver && !observerFinished) {
          observerFinished = true;
          const partialEnd = activeObserver.finish();
          if (partialEnd.usage && !finalUsage) finalUsage = partialEnd.usage;
          const partialReceipt = publicReceiptId(partialEnd.receiptId, (text) => maskProviderText(text, candidate.apiKey));
          if (partialReceipt && !finalReceiptId) finalReceiptId = partialReceipt;
          if (usageAttempt) {
            if (partialEnd.usage && !usageAttempt.usage) usageAttempt.usage = partialEnd.usage;
            Object.assign(usageAttempt, usageReceiptFields(partialReceipt ?? finalReceiptId, usageAttempt.upstreamReceiptIds));
          }
        }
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

    if (!lastObservedCandidate && paidBlockedError) {
      lastCandidate = paidBlockedError.candidate;
      finalStatus = 403;
      finalComplete = false;
      finalErrorCode = API_KEY_PAID_CONSENT_REQUIRED;
      finalErrorMsg = paidBlockedError.message;
      sendError(403, API_KEY_PAID_CONSENT_REQUIRED, paidBlockedError.message, "gateway");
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
    const attributedCandidate = lastObservedCandidate ?? lastCandidate;
    const attemptedSummary = committedCascade.attemptedSummary ?? buildAttemptedSummary(attemptRecords);
    const why =
      finalErrorCode === API_KEY_PAID_CONSENT_REQUIRED
        ? "paid-consent-required"
        : finalErrorCode === "pure_labor_exhausted"
          ? "pure-labor-exhausted"
        : committedCascade.cascadedFrom
          ? "apikey-pure-labor-cascade"
          : plan.isVirtualPoolRequest
            ? "apikey-pure-labor-pool"
            : attributedCandidate.isPoolFailover || attempts > 1
              ? "apikey-pool-failover"
              : "apikey-provider-direct";
    logUsage({
      t: new Date().toISOString(),
      callId,
      ...(turnId ? { turnId } : {}),
      model: params.requestedModel,
      upstreamModel: attributedCandidate.upstreamModelId,
      provider: `apikey:${attributedCandidate.provider.providerId}`,
      status: finalStatus,
      complete: finalComplete,
      ...apiKeyUsageReceipt(upstreamAttempts, finalUsage, finalReceiptId),
      ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
      ...(finalErrorMsg ? { error: finalErrorMsg } : {}),
      ...(attributedCandidate.keyHint ? { keyHint: attributedCandidate.keyHint } : {}),
      ...(committedCascade.cascadedFrom ? { cascadedFrom: committedCascade.cascadedFrom } : {}),
      ...(committedCascade.cascadeReason ? { cascadeReason: committedCascade.cascadeReason } : {}),
      ...(attemptedSummary ? { attemptedSummary } : {}),
      attempts,
      account: attributedCandidate.provider.displayName,
      why,
      durationMs: Date.now() - started,
    });
  }
}
