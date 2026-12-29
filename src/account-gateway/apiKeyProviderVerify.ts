import { readApiKeyProviderStoreSnapshot } from "../infra/gateway/credentialBundleOwner";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  API_KEY_PAID_CONSENT_REQUIRED,
  ApiKeyProviderVerifyInput,
  ApiKeyProviderVerifyResult,
  PURE_LABOR_POOL_PROVIDER_ID,
  isApiKeyModelEnabled,
} from "../shared/contracts/apiKeyProviders";
import {
  evaluateBlindProbeOutput,
  mergeModelBlindProbes,
  type ModelBlindProbeDefinition,
  type ModelBlindProbeEval,
} from "../shared/contracts/modelBlindProbes";
import { redactSecrets } from "../shared/redaction";
import { maskAccountSecrets } from "./accountVault";
import {
  buildProviderRequestHeaders,
  httpErr,
  maskKeyHint,
  maskProviderText,
  normalizeAndValidateProviderBaseUrl,
} from "./apiKeyProviderProxy";
import {
  assertCandidatePaidAllowed, readGatewayBillingPolicy,
  type ManualSelectedApiKeyTarget,
} from "./paidBillingGate";
import { registerAccountSecrets } from "./mcpVault";

const DEFAULT_VERIFY_PROBE_TIMEOUT_MS = 45_000;

function redactVerifyOutputFull(text: string, apiKey?: string): string {
  let out = redactSecrets(maskAccountSecrets(text));
  if (apiKey && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join(maskKeyHint(apiKey));
  }
  return out;
}

function extractResponsesJsonText(parsed: Row): string {
  if (typeof parsed.output_text === "string" && parsed.output_text.trim()) {
    return parsed.output_text;
  }
  const respObj = isRow(parsed.response) ? parsed.response : parsed;
  if (typeof respObj.output_text === "string" && respObj.output_text.trim()) {
    return respObj.output_text;
  }
  const parts: string[] = [];
  if (Array.isArray(respObj.output)) {
    for (const item of respObj.output) {
      if (!isRow(item)) continue;
      if (item.type === "reasoning") continue;
      if (typeof item.text === "string") parts.push(item.text);
      if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (!isRow(block)) continue;
          if (typeof block.text === "string") parts.push(block.text);
        }
      }
    }
  }
  if (parts.length > 0) return parts.join("");
  return extractChatCompletionsJsonText(parsed);
}

function extractChatCompletionsJsonText(parsed: Row): string {
  if (!Array.isArray(parsed.choices) || !parsed.choices.length) return "";
  const first = parsed.choices[0];
  if (!isRow(first)) return "";
  const msg = isRow(first.message) ? first.message : isRow(first.delta) ? first.delta : undefined;
  if (!msg) return typeof first.text === "string" ? first.text : "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (isRow(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

export function extractVerifyProbeText(
  protocol: "responses" | "chat_completions",
  rawBody: string,
): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRow(parsed)) {
        return protocol === "responses"
          ? extractResponsesJsonText(parsed)
          : extractChatCompletionsJsonText(parsed) || extractResponsesJsonText(parsed);
      }
    } catch (err) {
      void err;
    }
  }

  const deltas: string[] = [];
  let completedFallback = "";
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!isRow(parsed)) continue;
      const type = typeof parsed.type === "string" ? parsed.type : "";
      if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
        deltas.push(parsed.delta);
        continue;
      }
      if (type === "response.output_text.done" && typeof parsed.text === "string" && !deltas.length) {
        completedFallback = parsed.text;
        continue;
      }
      if (type === "response.completed" && isRow(parsed.response)) {
        const full = extractResponsesJsonText(parsed.response);
        if (full) completedFallback = full;
        continue;
      }
      if (Array.isArray(parsed.choices)) {
        const piece = extractChatCompletionsJsonText(parsed);
        if (piece) deltas.push(piece);
      }
    } catch (err) {
      void err;
    }
  }

  return deltas.length > 0 ? deltas.join("") : completedFallback;
}

function prefersResponsesWire(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return /^(?:gpt-[56]|o1\b|o3\b|o4\b|codex\b)|\/(?:gpt-[56]|o1\b|o3\b|o4\b|codex\b)/.test(lower);
}

async function executeSingleBlindProbe(params: {
  baseUrl: string;
  modelId: string;
  apiKey: string | undefined;
  defaultHeaders?: Record<string, string>;
  probe: ModelBlindProbeDefinition;
  protocol: "responses" | "chat_completions";
  fetchFn: typeof fetch;
  timeoutMs: number;
}): Promise<{ status: number; ok: boolean; text: string; errorText?: string }> {
  const { baseUrl, modelId, apiKey, defaultHeaders, probe, protocol, fetchFn, timeoutMs } = params;
  const isResponses = protocol === "responses";
  const endpoint = isResponses ? `${baseUrl}/responses` : `${baseUrl}/chat/completions`;
  const payload = isResponses
    ? {
        model: modelId,
        stream: true,
        max_output_tokens: probe.maxOutputTokens,
        input: [{ role: "user", content: [{ type: "input_text", text: probe.prompt }] }],
      }
    : {
        model: modelId,
        stream: false,
        max_tokens: probe.maxOutputTokens,
        messages: [{ role: "user", content: probe.prompt }],
      };

  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...buildProviderRequestHeaders(
        apiKey,
        defaultHeaders,
        isResponses ? "text/event-stream" : "application/json",
        { normalizeCodexCliHeaders: true },
      ),
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text().catch(() => "");
  if (!response.ok) {
    return {
      status: response.status,
      ok: false,
      text: "",
      errorText: maskProviderText(rawText || `HTTP ${response.status}`, apiKey) || `HTTP ${response.status}`,
    };
  }

  const extracted = extractVerifyProbeText(protocol, rawText);
  return {
    status: response.status,
    ok: true,
    text: redactVerifyOutputFull(extracted, apiKey),
  };
}

export async function verifyApiKeyProviderModels(
  dataDir: string,
  rawInput: ApiKeyProviderVerifyInput | unknown,
  opts?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    manualSelectedTarget?: ManualSelectedApiKeyTarget;
    ownerManualVerify?: boolean;
  },
): Promise<ApiKeyProviderVerifyResult> {
  const input = ApiKeyProviderVerifyInput.parse(rawInput);
  const normProviderId = input.providerId.trim().toLowerCase();
  const { providers, secrets, multiSecrets } = readApiKeyProviderStoreSnapshot(dataDir);
  const provider = providers.find((p) => p.providerId === normProviderId);
  if (!provider) {
    throw httpErr(`未找到 API Key 渠道: ${normProviderId}`, 404, "provider_not_found");
  }

  const baseUrl = normalizeAndValidateProviderBaseUrl(provider.baseUrl);
  const modelId =
    input.modelId?.trim() ||
    provider.models.find((m) => isApiKeyModelEnabled(m))?.id ||
    provider.models[0]?.id;
  if (!modelId) {
    throw httpErr("该渠道暂无可验真模型，请先拉取模型列表或手动添加模型", 400, "no_model_to_verify");
  }

  const entries =
    multiSecrets[normProviderId] ??
    (secrets[normProviderId] ? [{ id: "default", apiKey: secrets[normProviderId] }] : []);
  for (const entry of entries) {
    registerAccountSecrets({ apiKey: entry.apiKey });
  }

  let chosenSecret: string | undefined;
  let chosenKeyId: string | undefined;
  if (input.keyId?.trim()) {
    const wantedKeyId = input.keyId.trim();
    const hit = entries.find((e) => e.id === wantedKeyId);
    if (!hit) {
      throw httpErr(`未找到指定的密钥 ID: ${wantedKeyId}`, 404, "key_not_found");
    }
    chosenSecret = hit.apiKey;
    chosenKeyId = hit.id;
  } else if (provider.keys?.length && entries.length > 0) {
    const byId = new Map(entries.map((e) => [e.id, e.apiKey]));
    const activePub =
      provider.keys.find((k) => k.enabled && !k.skipReason && byId.has(k.id)) ??
      provider.keys.find((k) => k.enabled && byId.has(k.id));
    chosenSecret = (activePub ? byId.get(activePub.id) : undefined) ?? entries[0]?.apiKey;
    chosenKeyId = activePub && byId.has(activePub.id) ? activePub.id : entries[0]?.id;
  } else {
    chosenSecret = entries[0]?.apiKey;
    chosenKeyId = entries[0]?.id ?? (provider.hasApiKey ? undefined : "keyless");
  }

  const keyHint = chosenSecret ? maskKeyHint(chosenSecret) : undefined;
  const effectiveManualSelectedTarget: ManualSelectedApiKeyTarget | undefined =
    opts?.manualSelectedTarget ??
    (opts?.ownerManualVerify === true && normProviderId !== PURE_LABOR_POOL_PROVIDER_ID
      ? {
          providerId: normProviderId,
          upstreamModelId: modelId,
          ...(chosenKeyId ? { keyId: chosenKeyId } : {}),
        }
      : undefined);
  const checkBilling = () => assertCandidatePaidAllowed({
    provider,
    upstreamModelId: modelId,
    apiKey: chosenSecret,
    keyId: chosenKeyId,
    explicitPaidConsent: input.allowPaid === true,
    ...(effectiveManualSelectedTarget ? { manualSelectedTarget: effectiveManualSelectedTarget } : {}),
    isFallbackCandidate: false,
    isAutoRouted: !effectiveManualSelectedTarget,
  }, { billingPolicy: readGatewayBillingPolicy(dataDir) });

  checkBilling();
  const mergedProbes = mergeModelBlindProbes(input.customProbes);
  const selectedProbes = input.probeIds?.length
    ? input.probeIds
        .map((id) => mergedProbes.find((p) => p.id === id))
        .filter((p): p is ModelBlindProbeDefinition => Boolean(p))
    : mergedProbes;
  if (!selectedProbes.length) {
    throw httpErr("未找到匹配的盲测探针定义", 400, "probe_not_found");
  }

  let activeProtocol: "responses" | "chat_completions" =
    input.protocol ?? (prefersResponsesWire(modelId) ? "responses" : "chat_completions");
  let allowProtocolFallback = input.protocol === undefined;

  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_VERIFY_PROBE_TIMEOUT_MS;
  const totalStarted = Date.now();
  const evalResults: ModelBlindProbeEval[] = [];

  for (const probe of selectedProbes) {
    if (evalResults.length) checkBilling();
    const probeStarted = Date.now();
    try {
      let res = await executeSingleBlindProbe({
        baseUrl,
        modelId,
        apiKey: chosenSecret,
        defaultHeaders: provider.defaultHeaders,
        probe,
        protocol: activeProtocol,
        fetchFn,
        timeoutMs,
      });
      if (!res.ok && allowProtocolFallback && (res.status === 404 || res.status === 405)) {
        const alternate: "responses" | "chat_completions" =
          activeProtocol === "responses" ? "chat_completions" : "responses";
        allowProtocolFallback = false;
        checkBilling();
        const altRes = await executeSingleBlindProbe({
          baseUrl,
          modelId,
          apiKey: chosenSecret,
          defaultHeaders: provider.defaultHeaders,
          probe,
          protocol: alternate,
          fetchFn,
          timeoutMs,
        });
        if (altRes.ok || (altRes.status !== 404 && altRes.status !== 405)) {
          activeProtocol = alternate;
          res = altRes;
        }
      } else {
        allowProtocolFallback = false;
      }

      const latencyMs = Math.max(0, Date.now() - probeStarted);
      if (!res.ok) {
        const safeErr = res.errorText ?? `HTTP ${res.status}`;
        evalResults.push({
          probeId: probe.id,
          title: probe.title,
          passed: false,
          score: 0,
          verdict: "fail",
          summary: `上游请求失败 (HTTP ${res.status}): ${safeErr}`,
          checks: [{ label: "上游响应状态", ok: false, detail: `HTTP ${res.status}: ${safeErr}` }],
          latencyMs,
          error: safeErr,
        });
        continue;
      }

      const evaluated = evaluateBlindProbeOutput(probe, res.text);
      evalResults.push({
        ...evaluated,
        outputPreview: evaluated.outputPreview
          ? redactVerifyOutputFull(evaluated.outputPreview, chosenSecret)
          : undefined,
        latencyMs,
      });
    } catch (err) {
      if (isRow(err) && err.code === API_KEY_PAID_CONSENT_REQUIRED) throw err;
      const latencyMs = Math.max(0, Date.now() - probeStarted);
      const safeErr =
        maskProviderText(err instanceof Error ? err.message : String(err ?? "探针请求异常"), chosenSecret) ||
        "探针请求异常";
      evalResults.push({
        probeId: probe.id,
        title: probe.title,
        passed: false,
        score: 0,
        verdict: "fail",
        summary: `探针请求异常：${safeErr}`,
        checks: [{ label: "网络连通性", ok: false, detail: safeErr }],
        latencyMs,
        error: safeErr,
      });
    }
  }

  const totalLatencyMs = Math.max(0, Date.now() - totalStarted);
  const hasFail = evalResults.some((r) => r.verdict === "fail");
  const hasSuspect = evalResults.some((r) => r.verdict === "suspect");
  const overallVerdict: "pass" | "suspect" | "fail" = hasFail
    ? "fail"
    : hasSuspect
      ? "suspect"
      : "pass";
  const avgScore = Math.round(
    evalResults.reduce((acc, r) => acc + r.score, 0) / Math.max(1, evalResults.length),
  );
  const summary =
    overallVerdict === "pass"
      ? `模型「${modelId}」全部 ${evalResults.length} 项盲测探针通过（均分 ${avgScore} 分，耗时 ${totalLatencyMs}ms）`
      : overallVerdict === "suspect"
        ? `模型「${modelId}」盲测存在存疑项（均分 ${avgScore} 分），建议查看探针输出复核`
        : `模型「${modelId}」盲测未通过（均分 ${avgScore} 分），高度疑似老旧模型掺假或渠道异常`;

  return ApiKeyProviderVerifyResult.parse({
    ok: overallVerdict !== "fail",
    providerId: normProviderId,
    modelId,
    ...(keyHint ? { keyHint } : {}),
    protocolUsed: activeProtocol,
    overallVerdict,
    totalLatencyMs,
    summary: redactVerifyOutputFull(summary, chosenSecret),
    probes: evalResults,
  });
}
