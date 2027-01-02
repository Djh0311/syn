import { randomUUID } from "node:crypto";
import { checkSecretsForOpenAIResponses } from "../shared/redaction";
import { reasoningSessionKey, hasReasoningFingerprint, rememberUpstreamReasoning } from "./reasoningFingerprintCache";
import { pipeApiKeySse } from "./apiKeyPreDeliveryFailover";
import { readUpstreamErrorBody, type ApiKeyProviderStoreOps } from "./apiKeyProviderCatalog";
export { fetchApiKeyProviderModelsWithStore, testApiKeyProviderConnectionWithStore, parseUpstreamModelsPayload } from "./apiKeyProviderCatalog";
export type { ApiKeyProviderStoreOps } from "./apiKeyProviderCatalog";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StoredApiKeySecretEntry } from "../infra/gateway/credentialBundleOwner";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  API_KEY_PAID_CONSENT_REQUIRED,
  PURE_LABOR_POOL_PROVIDER_ID,
} from "../shared/contracts/apiKeyProviders";
import {
  buildProviderRequestHeaders, normalizeAndValidateProviderBaseUrl,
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
  classifyApiKeyUpstreamFailure,
  createApiKeyStreamObserver, acquireWelfareConcurrency, recordWelfareRound, refreshWelfarePoolHealth,
  extractUsageFromPayload,
  isProviderMarkedResponsesUnsupported,
  parseApiKeyRetryAfterMs,
  recordApiKeyCandidateFailure,
  recordApiKeyCandidateSuccess,
  resolveApiKeyExecutionPlan,
  type ApiKeyExecutionCandidate,
  type ApiKeyStreamObservedUsage,
} from "./welfareLaborPool";

const DEFAULT_CHAT_TIMEOUT_MS = 300_000;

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
    sessionId?: string;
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
  const reasoningSession = reasoningSessionKey(dataDir, req.headers, params.sessionId);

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
    const secretCheck = checkSecretsForOpenAIResponses(body, serialized, {
      protocol, maskKnownSecrets: maskAccountSecrets,
      isVerifiedReasoningCiphertext: value => hasReasoningFingerprint(reasoningSession, value),
    });
    if (!secretCheck.ok) {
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
        hitCategory: secretCheck.hitCategory, hitPath: secretCheck.hitPath,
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

  const clientAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) clientAbort.abort(new Error("client_connection_closed"));
  };
  res.once("close", onClose);
  const onRequestAborted = () => clientAbort.abort(new Error("client_request_aborted"));
  req.once("aborted", onRequestAborted);
  if (req.aborted || res.destroyed) onRequestAborted();

  const detachClient = () => { res.off("close", onClose); req.off("aborted", onRequestAborted); };
  const groupPolicies = store.getGroupPolicies?.(dataDir);
  const makePlan = () => resolveApiKeyExecutionPlan({
    dataDir,
    parsedModel,
    protocol,
    explicitPaidConsent: params.explicitPaidConsent,
    providers: allProviders,
    secretEntriesByProvider,
    ...(groupPolicies ? { groupPolicies } : {}),
    ...(preferredKeyId ? { preferredKeyId } : {}),
  });
  let plan = makePlan();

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
    detachClient();
    return true;
  }

  if (plan.isPureLaborTarget && plan.hasPoolFailover && !manualSelectedTarget) {
    try {
      const billingPolicy = readGatewayBillingPolicy(dataDir);
      await refreshWelfarePoolHealth({
        dataDir, providers: allProviders, poolEmpty: plan.candidates.length === 0, signal: clientAbort.signal,
        probe: async provider => {
          const baseUrl = normalizeAndValidateProviderBaseUrl(provider.baseUrl);
          if (isBlockedWelfareHost(new URL(baseUrl).hostname, billingPolicy)) return 403;
          const key = secretEntriesByProvider[provider.providerId]?.[0]?.apiKey;
          const response = await (params.fetchImpl ?? fetch)(baseUrl + "/models", {
            method: "GET", redirect: "error", signal: AbortSignal.timeout(2_000),
            headers: buildProviderRequestHeaders(key, provider.defaultHeaders),
          });
          if (response.body) {
            try {
              await response.body.cancel();
            } catch {
              return response.status;
            }
          }
          return response.status;
        },
      });
      const refreshed = makePlan();
      if (refreshed.ok) plan = refreshed;
    } catch (probeErr) {
      void probeErr;
      // A caller may stop while sharing a station's metadata probe with another request.
      if (clientAbort.signal.aborted) {
        detachClient();
        recordWelfareRound(
          dataDir,
          false,
          499,
          String(clientAbort.signal.reason?.message ?? "client_stop"),
          turnId ?? callId,
        );
        logUsage({
          t: new Date().toISOString(),
          callId,
          ...(turnId ? { turnId } : {}),
          model: params.requestedModel,
          provider: `apikey:${parsedModel.providerId}`,
          status: 499,
          complete: false,
          errorCode: "client_aborted",
          error: String(clientAbort.signal.reason?.message ?? "client_stop"),
          attempts: 0,
          account: directTarget?.displayName ?? PURE_LABOR_POOL_PROVIDER_ID,
          why: "client-aborted-during-probe",
          durationMs: Date.now() - started,
        });
        return true;
      }
    }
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
      detachClient();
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
    detachClient();
    return true;
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const firstChunkMs = params.firstChunkMs ?? params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  const streamIdleMs = params.streamIdleMs ?? params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;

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

      finalUsage = null;
      finalReceiptId = undefined;
      finalErrorCode = undefined;
      finalErrorMsg = undefined;
      committedCascade = {};
      attempts += 1;
      const releaseConcurrency = plan.isPureLaborTarget ? acquireWelfareConcurrency(dataDir, candidate.provider.providerId) : () => {};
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
      interrupted.then(undefined, () => undefined);
      const onSignalAbort = () => {
        rejectInterrupted(attemptSignal.reason ?? new Error("aborted"));
        if (reader) {
          void reader.cancel().catch((cancelErr) => {
            void cancelErr;
          });
        }
      };
      attemptSignal.addEventListener("abort", onSignalAbort, { once: true });
      if (attemptSignal.aborted) onSignalAbort();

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

        if (clientAbort.signal.aborted) break;
        finalStatus = upstream.status;
        usageAttempt.status = upstream.status;
        Object.assign(usageAttempt, usageReceiptFields(undefined, upstreamHeaderReceiptIds(upstream.headers,
          text => maskProviderText(text, candidate.apiKey))));
        if (!upstream.ok) {
          const rawErr = await readUpstreamErrorBody(upstream, attemptSignal);
          if (clientAbort.signal.aborted) break;
          const maskedRaw = maskProviderText(rawErr || `HTTP ${upstream.status}`, candidate.apiKey);
          let detail = maskedRaw || `HTTP ${upstream.status}`;
          let upstreamCode: string | number | undefined;
          let errorType: string | undefined;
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
              if (typeof errObj.type === "string" && errObj.type.trim()) {
                errorType = errObj.type.trim();
              }
              if (typeof errObj.code === "string" || typeof errObj.code === "number") {
                upstreamCode = errObj.code;
              } else if (errorType) {
                upstreamCode = errorType;
              }
              if (typeof errObj.message === "string" && errObj.message.trim()) {
                detail = maskProviderText(errObj.message, candidate.apiKey);
              }
            }
          } catch (parseErr) {
            void parseErr;
          }

          if (clientAbort.signal.aborted) break;
          const retryAfterMs = parseApiKeyRetryAfterMs(upstream.headers.get("retry-after"), parsedJson);
          const classified = classifyApiKeyUpstreamFailure({
            status: upstream.status,
            upstreamCode,
            errorType,
            errorText: detail,
            rawBody: maskedRaw,
            protocol,
          });
          if (classified.modelNotFound) {
            modelUnsupportedKeys.add(modelSupportKey);
          } else if (classified.endpointUnsupported) {
            endpointUnsupportedProviders.add(candidate.provider.providerId);
          }
          if (classified.penalize) {
            recordApiKeyCandidateFailure({
              dataDir,
              providerId: candidate.provider.providerId,
              baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId,
              protocol,
              modelId: candidate.upstreamModelId,
              status: classified.effectiveStatus,
              retryAfterMs,
              upstreamCode: classified.upstreamCode,
              errorText: detail,
              rawBody: maskedRaw,
            });
          }

          const cause = classifyErrorCause({
            code: classified.upstreamCode,
            message: sanitizeErrorText(detail, maskAccountSecrets) || `HTTP ${upstream.status}`,
            status: upstream.status,
            retryAfterMs,
            source: "upstream",
            hasUpstreamResponse: true,
            extraMask: maskAccountSecrets,
          });
          lastUpstreamFailure = {
            status: upstream.status,
            code: String(cause.code ?? classified.upstreamCode ?? `http_${upstream.status}`),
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
          if (clientAbort.signal.aborted) break;
          if (classified.retryable && (hasOtherProviderCandidates || plan.isPureLaborTarget)) {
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
          const observer = createApiKeyStreamObserver(isSse, protocol, {
            onPayload: payload => { if (isResponsesWire) rememberUpstreamReasoning(reasoningSession, payload); },
          });
          observer.push(rawBuf);
          const endState = observer.finish();
          const redactionGate = createApiKeyStreamRedactionGate({ isSse, apiKey: candidate.apiKey, extraSecrets: headerSecrets });
          const safeOut = Buffer.concat([...redactionGate.push(rawBuf), ...redactionGate.finish()]);
          finalUsage = endState.usage;
          finalReceiptId = publicReceiptId(endState.receiptId, text => maskProviderText(text, candidate.apiKey));
          Object.assign(usageAttempt, usageReceiptFields(finalReceiptId, usageAttempt.upstreamReceiptIds));
          if (clientAbort.signal.aborted) break;
          commitResponseHeaders();
          res.end(safeOut);
          if (endState.streamError || !endState.sawTerminal) {
            const detail = maskProviderText(
              endState.streamError?.message ?? "Upstream stream ended prematurely without terminal event",
              candidate.apiKey,
            );
            const classified = classifyApiKeyUpstreamFailure({
              status: endState.streamError?.status,
              upstreamCode: endState.streamError?.code,
              errorType: endState.streamError?.type,
              errorText: detail,
              rawBody: detail,
              protocol,
            });
            finalStatus = classified.effectiveStatus;
            finalComplete = false;
            finalErrorCode = endState.streamError ? String(classified.upstreamCode ?? "stream_error") : "stream_aborted";
            finalErrorMsg = detail;
            if (classified.modelNotFound) modelUnsupportedKeys.add(modelSupportKey);
            else if (classified.endpointUnsupported) endpointUnsupportedProviders.add(candidate.provider.providerId);
            if (!clientAbort.signal.aborted && classified.penalize) {
              recordApiKeyCandidateFailure({
                dataDir,
                providerId: candidate.provider.providerId,
                baseUrl: candidate.provider.baseUrl,
                keyId: candidate.keyId,
                protocol,
                modelId: candidate.upstreamModelId,
                status: classified.effectiveStatus,
                retryAfterMs: endState.streamError?.retryAfterMs,
                upstreamCode: classified.upstreamCode,
                errorText: finalErrorMsg,
                rawBody: finalErrorMsg,
              });
            }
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
        const observer = createApiKeyStreamObserver(true, protocol, {
          onPayload: payload => { if (isResponsesWire) rememberUpstreamReasoning(reasoningSession, payload); },
        });
        activeObserver = observer;
        const allowPreDeliveryFailover =
          plan.isPureLaborTarget &&
          plan.hasPoolFailover &&
          isStream &&
          billingDecision.billingMode === "free" &&
          !manualSelectedTarget;
        const piped = await pipeApiKeySse({
          reader, observer, interrupted, signal: attemptSignal, res, protocol,
          apiKey: candidate.apiKey, extraSecrets: headerSecrets,
          allowPreDeliveryFailover,
          commitHeaders: commitResponseHeaders, onProgress: resetStreamIdleTimer,
        });
        const endState = piped.retryBeforeDelivery ? observer.finish() : piped.state;
        observerFinished = true;
        if (clientAbort.signal.aborted) break;
        finalUsage = endState.usage;
        finalReceiptId = publicReceiptId(endState.receiptId, text => maskProviderText(text, candidate.apiKey));
        Object.assign(usageAttempt, usageReceiptFields(finalReceiptId, usageAttempt.upstreamReceiptIds));
        if (piped.emptyStream && !allowPreDeliveryFailover) {
          if (clientAbort.signal.aborted) break;
          if (hasRemainingCandidates || plan.isPureLaborTarget) {
            usageAttempt.status = 502;
            recordApiKeyCandidateFailure({
              dataDir, providerId: candidate.provider.providerId, baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId, protocol, modelId: candidate.upstreamModelId,
              status: 502, errorText: "Empty SSE upstream stream",
            });
            attemptRecords.push({
              modelId: candidate.upstreamModelId, providerId: candidate.provider.providerId,
              providerName: candidate.provider.displayName, status: 502,
              code: "empty_upstream_stream", detail: "Empty SSE upstream stream",
            });
            lastUpstreamFailure = { status: 502, code: "empty_upstream_stream", detail: "Empty SSE upstream stream" };
            finalUsage = null;
            finalReceiptId = undefined;
            continue;
          }
          commitResponseHeaders();
          res.end();
          finalComplete = false;
          finalStatus = 502;
          finalErrorCode = "stream_aborted";
          finalErrorMsg = "Empty SSE upstream stream";
          return true;
        }
        if (piped.retryBeforeDelivery) {
          if (clientAbort.signal.aborted) break;
          const emptyMsg = piped.emptySuccess
            ? "Upstream completed without any substantive output"
            : "Empty or prematurely ended SSE upstream stream";
          const detail = maskProviderText(endState.streamError?.message ?? emptyMsg, candidate.apiKey);
          const classified = classifyApiKeyUpstreamFailure({
            status: endState.streamError?.status,
            upstreamCode: endState.streamError?.code ?? (piped.emptySuccess ? "empty_upstream_response" : undefined),
            errorType: endState.streamError?.type,
            errorText: detail,
            rawBody: detail,
            protocol,
          });
          usageAttempt.status = classified.effectiveStatus;
          usageAttempt.usage = endState.usage;
          if (classified.modelNotFound) modelUnsupportedKeys.add(modelSupportKey);
          else if (classified.endpointUnsupported) endpointUnsupportedProviders.add(candidate.provider.providerId);
          if (classified.penalize) {
            recordApiKeyCandidateFailure({
              dataDir, providerId: candidate.provider.providerId, baseUrl: candidate.provider.baseUrl,
              keyId: candidate.keyId, protocol, modelId: candidate.upstreamModelId,
              status: classified.effectiveStatus, retryAfterMs: endState.streamError?.retryAfterMs,
              upstreamCode: classified.upstreamCode, errorText: detail, rawBody: detail,
            });
          }
          const codeStr = String(classified.upstreamCode ?? "stream_error");
          attemptRecords.push({ modelId: candidate.upstreamModelId, providerId: candidate.provider.providerId,
            providerName: candidate.provider.displayName, status: classified.effectiveStatus, code: codeStr, detail });
          lastUpstreamFailure = { status: classified.effectiveStatus, code: codeStr, detail };
          finalUsage = null;
          finalReceiptId = undefined;
          if (!classified.retryable) {
            finalStatus = classified.effectiveStatus;
            finalComplete = false;
            finalErrorCode = codeStr;
            finalErrorMsg = detail;
            sendError(classified.effectiveStatus, codeStr, detail);
            return true;
          }
          continue;
        }
        const isEmptySuccess = Boolean(piped.emptySuccess) || (!endState.streamError && endState.sawTerminal && !endState.hasSubstantiveOutput);
        if (!endState.streamError && endState.sawTerminal && !isEmptySuccess) {
          finalStatus = upstream.status;
          finalComplete = true;
          recordApiKeyCandidateSuccess({
            dataDir,
            providerId: candidate.provider.providerId,
            keyId: candidate.keyId,
          });
          return true;
        }

        const detail = maskProviderText(
          isEmptySuccess
            ? "Upstream completed without any substantive output"
            : (endState.streamError?.message ?? "Upstream stream ended prematurely without terminal event"),
          candidate.apiKey,
        );
        const classified = classifyApiKeyUpstreamFailure({
          status: isEmptySuccess ? 502 : endState.streamError?.status,
          upstreamCode: isEmptySuccess ? "empty_upstream_response" : endState.streamError?.code,
          errorType: endState.streamError?.type,
          errorText: detail,
          rawBody: detail,
          protocol,
        });
        finalStatus = classified.effectiveStatus;
        finalComplete = false;
        finalErrorCode = isEmptySuccess
          ? "empty_upstream_response"
          : (endState.streamError ? String(classified.upstreamCode ?? "stream_error") : "stream_aborted");
        finalErrorMsg = detail;
        if (!res.headersSent) sendError(finalStatus, finalErrorCode, finalErrorMsg);
        if (classified.modelNotFound) modelUnsupportedKeys.add(modelSupportKey);
        else if (classified.endpointUnsupported) endpointUnsupportedProviders.add(candidate.provider.providerId);
        if (!clientAbort.signal.aborted && classified.penalize) {
          recordApiKeyCandidateFailure({
            dataDir,
            providerId: candidate.provider.providerId,
            baseUrl: candidate.provider.baseUrl,
            keyId: candidate.keyId,
            protocol,
            modelId: candidate.upstreamModelId,
            status: classified.effectiveStatus,
            retryAfterMs: endState.streamError?.retryAfterMs,
            upstreamCode: classified.upstreamCode,
            errorText: finalErrorMsg,
            rawBody: finalErrorMsg,
          });
        }
        return true;
      } catch (err) {
        const idleOrFirstTimedOut = attemptDeadline.signal.aborted && !clientAbort.signal.aborted;
        const clientClosed = clientAbort.signal.aborted;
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
              modelId: candidate.upstreamModelId,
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
          modelId: candidate.upstreamModelId,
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
        releaseConcurrency();
        clearTimeout(timerHandle);
        attemptSignal.removeEventListener("abort", onSignalAbort);
        if (activeObserver && !observerFinished) {
          observerFinished = true;
          const partialEnd = activeObserver.finish();
          if (res.headersSent && partialEnd.usage && !finalUsage) finalUsage = partialEnd.usage;
          const partialReceipt = publicReceiptId(partialEnd.receiptId, (text) => maskProviderText(text, candidate.apiKey));
          if (res.headersSent && partialReceipt && !finalReceiptId) finalReceiptId = partialReceipt;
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
      finalErrorMsg = maskProviderText(String(clientAbort.signal.reason?.message ?? "client_aborted")) || "client_aborted";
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
    detachClient();
    if (plan.isPureLaborTarget) recordWelfareRound(dataDir, finalComplete, finalStatus,
      clientAbort.signal.aborted ? String(clientAbort.signal.reason?.message ?? "client_stop") : undefined,
      turnId ?? callId);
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
