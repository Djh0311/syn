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

const MODEL_NAME_ERROR_RE =
  /\b(?:invalid|unknown|unsupported)\s+model\b|\bmodel\b[^\n.;]{0,40}\b(?:not\s+found|does\s+not\s+exist|unavailable)\b|无效(?:的)?模型|模型不存在|未知模型/i;
const MISSING_REQUIRED_RE =
  /\b(?:missing[_\s]+required|field\s+required|is\s+required|required\s+(?:parameter|param|field|argument|option|property))\b|缺少必填|必填(?:参数|字段)/i;
const REASONING_REJECT_CODE_RE =
  /(?:unsupported|unknown|invalid|unrecognized|unexpected|forbidden|disallowed).*(?:reasoning|effort)|(?:reasoning|effort).*(?:unsupported|unknown|not[_-]supported|not[_-]allowed)/i;
const REASONING_REJECT_BEFORE_RE =
  /(?:(?:unknown|unsupported|unrecognized|unexpected|invalid|forbidden|disallowed|unaccepted)\s+(?:parameter|param|field|argument|option|property|key)s?|invalid\s+value\s+for|unsupported\s+value\s+for|(?:does\s+not|doesn't)\s+support(?:\s+(?:the\s+)?(?:parameter|param|field|argument|option|property))?|cannot\s+use(?:\s+(?:the\s+)?(?:parameter|param|field|argument|option|property))?|not\s+supported(?:\s+for)?(?:\s+(?:parameter|param|field))?|(?:extra\s+inputs?\s+are\s+not\s+permitted|additional\s+properties\s+are\s+not\s+allowed)[^\n]{0,32})(?:\s*[:=]\s*|\s+)['"`]?(?:reasoning(?:\.effort|\s+effort)?|effort)\b(?!\s+model\b)/i;
const REASONING_REJECT_BEFORE_ZH_RE =
  /(?:不支持|未知|无效|不允许|非法|多余)(?:的)?(?:参数|字段|选项|属性)?\s*[:：=]?\s*['"`]?(?:reasoning(?:\.effort|\s+effort)?|effort)\b(?!\s+model\b)/i;
const REASONING_REJECT_AFTER_RE =
  /(?:^|[\s'"`({\[,;:])(?:reasoning(?:\.effort|\s+effort)?|effort)\b(?!\s+model\b)['"`]?\s*(?:(?:parameter|param|field|argument|option|property|key)\s+)?(?:(?:is\s+)?not\s+(?:a\s+valid\s+|an?\s+allowed\s+|a\s+supported\s+)?(?:field|parameter|param|argument|option|property)|(?:is\s+|are\s+)?(?:unknown|unsupported|unrecognized|unexpected|invalid|forbidden|not\s+supported|not\s+allowed|not\s+permitted)|[:：]\s*(?:extra\s+inputs?\s+are\s+not\s+permitted|additional\s+properties\s+are\s+not\s+allowed|unknown|unsupported|unrecognized|unexpected|invalid|not\s+supported|not\s+allowed|not\s+permitted|forbidden)|(?:参数|字段|选项|属性)?\s*(?:不被允许|不允许|不支持|无效|未知|非法))/i;

function isReasoningParamName(param: string): boolean {
  const norm = param.trim().toLowerCase().replace(/^body\./, "");
  return norm === "reasoning" || norm === "reasoning.effort" || norm === "effort";
}

function isMissingRequiredCode(code: string): boolean {
  const norm = code.trim().toLowerCase();
  return (
    norm === "missing" ||
    norm === "missing_required_parameter" ||
    norm.endsWith(".missing") ||
    norm.startsWith("missing_required")
  );
}

function isReasoningRejectCode(code: string): boolean {
  const norm = code.trim().toLowerCase();
  return Boolean(norm) && !isMissingRequiredCode(norm) && REASONING_REJECT_CODE_RE.test(norm);
}

function normalizeOptionalTimeoutMs(ms?: number): number | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(Math.ceil(ms), 2_147_483_647);
}

export function isReasoningParamRejected(status: number, rawErrorText?: string): boolean {
  if (status !== 400 || !rawErrorText) return false;
  const trimmed = rawErrorText.trim();
  if (!trimmed) return false;

  const textCandidates: string[] = [];
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRow(parsed)) {
        const errObj = isRow(parsed.error) ? parsed.error : parsed;
        const codes = [
          typeof errObj.code === "string" ? errObj.code.trim() : "",
          typeof parsed.code === "string" ? parsed.code.trim() : "",
          typeof parsed.error === "string" ? parsed.error.trim() : "",
        ].filter(Boolean);

        for (const candidate of [parsed.error, errObj.message, parsed.message, errObj.detail, parsed.detail]) {
          if (typeof candidate === "string" && candidate.trim()) {
            textCandidates.push(candidate.trim());
          }
        }
        const structuredText = textCandidates.join("\n");

        const explicitParam =
          typeof errObj.param === "string" && errObj.param.trim()
            ? errObj.param.trim()
            : typeof parsed.param === "string" && parsed.param.trim()
              ? parsed.param.trim()
              : undefined;
        if (explicitParam) {
          if (!isReasoningParamName(explicitParam)) return false;
          if (codes.some(isMissingRequiredCode) || MISSING_REQUIRED_RE.test(structuredText)) {
            return false;
          }
          return true;
        }

        if (Array.isArray(parsed.detail)) {
          const locEntries = parsed.detail
            .filter((item): item is Row => isRow(item) && Array.isArray(item.loc))
            .map((item) => ({
              locPath: (item.loc as unknown[])
                .map((seg: unknown) => String(seg))
                .filter((seg: string) => seg !== "body")
                .join("."),
              msg: typeof item.msg === "string" ? item.msg : "",
              type: typeof item.type === "string" ? item.type : "",
            }))
            .filter((entry) => entry.locPath.length > 0);
          if (locEntries.length > 0) {
            return locEntries.some(
              (entry) =>
                isReasoningParamName(entry.locPath) &&
                !isMissingRequiredCode(entry.type) &&
                !MISSING_REQUIRED_RE.test(entry.msg),
            );
          }
        }

        if (codes.some(isMissingRequiredCode)) {
          return false;
        }
        if (codes.some(isReasoningRejectCode)) {
          return true;
        }
      }
    } catch {
      // Fall back to raw text inspection below.
    }
  }

  const textToInspect = textCandidates.length > 0 ? textCandidates.join("\n") : trimmed;
  if (MODEL_NAME_ERROR_RE.test(textToInspect) || MISSING_REQUIRED_RE.test(textToInspect)) {
    return false;
  }
  return (
    REASONING_REJECT_BEFORE_RE.test(textToInspect) ||
    REASONING_REJECT_BEFORE_ZH_RE.test(textToInspect) ||
    REASONING_REJECT_AFTER_RE.test(textToInspect)
  );
}

function redactVerifyOutputFull(text: string, apiKey?: string): string {
  let out = redactSecrets(maskAccountSecrets(text));
  if (apiKey && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join(maskKeyHint(apiKey));
  }
  return out;
}

function sanitizeErrorText(raw: string | undefined, apiKey: string | undefined, fallback: string): string {
  const masked = raw ? maskProviderText(raw, apiKey).trim() : "";
  return masked || fallback;
}

function isThinkingBlockType(type: unknown): boolean {
  if (typeof type !== "string") return false;
  const norm = type.trim().toLowerCase();
  return norm === "reasoning" || norm === "thinking" || norm === "redacted_thinking";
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
      if (!isRow(item) || isThinkingBlockType(item.type)) continue;
      if (typeof item.text === "string") parts.push(item.text);
      if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (!isRow(block) || isThinkingBlockType(block.type)) continue;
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
      .map((part) => {
        if (!isRow(part) || isThinkingBlockType(part.type)) return "";
        return typeof part.text === "string" ? part.text : "";
      })
      .join("");
  }
  return "";
}

export interface VerifyProbeBodyInspection {
  text: string;
  streamError?: string;
  incompleteReason?: string;
  truncatedMessage?: string;
}

const STREAM_TRUNCATED_MESSAGE = "上游流式响应缺尾（未收到完成事件，未完成验真）";

function inspectChatChoicesStatus(choices: unknown): {
  streamError?: string;
  incompleteReason?: string;
  sawFinish: boolean;
} {
  if (!Array.isArray(choices)) return { sawFinish: false };
  let incompleteReason: string | undefined;
  let sawFinish = false;
  for (const choice of choices) {
    if (!isRow(choice)) continue;
    const fr = typeof choice.finish_reason === "string" ? choice.finish_reason.trim().toLowerCase() : "";
    if (!fr) continue;
    if (fr === "error") {
      return { streamError: "Upstream choice finish_reason=error", sawFinish: false };
    }
    if (fr === "length" || fr === "content_filter") {
      incompleteReason ??= fr;
      continue;
    }
    sawFinish = true;
  }
  return { incompleteReason, sawFinish };
}

function inspectPayloadErrorOrIncomplete(
  parsed: Row,
  eventName: string,
  treatInProgressAsIncomplete: boolean,
): { streamError?: string; incompleteReason?: string } {
  const ev = eventName.trim().toLowerCase();
  const payloadType = typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : "";
  const respObj = isRow(parsed.response) ? parsed.response : undefined;
  const topStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
  const respStatus = respObj && typeof respObj.status === "string" ? respObj.status.trim().toLowerCase() : "";
  const payloadErr =
    extractNonEmptyError(parsed.error) ??
    (respObj ? extractNonEmptyError(respObj.error) : undefined);

  if (
    ev === "error" ||
    ev === "response.failed" ||
    payloadType === "error" ||
    payloadType === "response.failed" ||
    topStatus === "failed" ||
    respStatus === "failed" ||
    Boolean(payloadErr)
  ) {
    return {
      streamError:
        payloadErr ??
        extractNonEmptyError(parsed) ??
        (payloadType || ev || "upstream_stream_error"),
    };
  }

  if (
    ev === "response.incomplete" ||
    payloadType === "response.incomplete" ||
    topStatus === "incomplete" ||
    respStatus === "incomplete"
  ) {
    return { incompleteReason: extractIncompleteReason(parsed) };
  }

  if (
    ev === "response.cancelled" ||
    payloadType === "response.cancelled" ||
    topStatus === "cancelled" ||
    respStatus === "cancelled"
  ) {
    return { incompleteReason: "cancelled" };
  }

  if (
    treatInProgressAsIncomplete &&
    (payloadType === "response.in_progress" || topStatus === "in_progress" || respStatus === "in_progress")
  ) {
    return { incompleteReason: "in_progress" };
  }

  return {};
}

function extractNonEmptyError(val: unknown): string | undefined {
  if (typeof val === "string") {
    const t = val.trim();
    return t || undefined;
  }
  if (!isRow(val)) return undefined;
  const msg = typeof val.message === "string" ? val.message.trim() : "";
  const code =
    typeof val.code === "string" && val.code.trim()
      ? val.code.trim()
      : typeof val.type === "string" && val.type.trim()
        ? val.type.trim()
        : "";
  if (msg && code) {
    return msg.toLowerCase().includes(code.toLowerCase()) ? msg : `${code}: ${msg}`;
  }
  if (msg) return msg;
  if (code) return code;
  const detail = typeof val.detail === "string" ? val.detail.trim() : "";
  if (detail) return detail;
  if (Object.keys(val).length > 0) {
    try {
      return JSON.stringify(val);
    } catch {
      return "upstream_error";
    }
  }
  return undefined;
}

function extractIncompleteReason(parsed: Row): string {
  const fromResp =
    isRow(parsed.response) &&
    isRow(parsed.response.incomplete_details) &&
    typeof parsed.response.incomplete_details.reason === "string"
      ? parsed.response.incomplete_details.reason.trim()
      : "";
  if (fromResp) return fromResp;
  const fromTop =
    isRow(parsed.incomplete_details) && typeof parsed.incomplete_details.reason === "string"
      ? parsed.incomplete_details.reason.trim()
      : "";
  return fromTop || "incomplete";
}

export function inspectVerifyProbeBody(
  protocol: "responses" | "chat_completions",
  rawBody: string,
): VerifyProbeBodyInspection {
  const trimmed = rawBody.trim();
  if (!trimmed) return { text: "" };

  let failedWholeJsonParse = false;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRow(parsed)) {
        const statusCheck = inspectPayloadErrorOrIncomplete(parsed, "", true);
        if (statusCheck.streamError) {
          return { text: "", streamError: statusCheck.streamError };
        }
        const chatStatus = inspectChatChoicesStatus(parsed.choices);
        if (chatStatus.streamError) {
          return { text: "", streamError: chatStatus.streamError };
        }
        if (statusCheck.incompleteReason) {
          return { text: "", incompleteReason: statusCheck.incompleteReason };
        }
        if (chatStatus.incompleteReason) {
          return { text: "", incompleteReason: chatStatus.incompleteReason };
        }
        const text =
          protocol === "responses"
            ? extractResponsesJsonText(parsed)
            : extractChatCompletionsJsonText(parsed) || extractResponsesJsonText(parsed);
        return { text };
      }
    } catch (err) {
      void err;
      failedWholeJsonParse = true;
    }
  }

  const deltas: string[] = [];
  const outputTextDoneParts: string[] = [];
  let completedFullText = "";
  let streamError: string | undefined;
  let incompleteReason: string | undefined;
  let currentEvent = "";
  let sawAnyDataLine = false;
  let sawDone = false;
  let sawResponsesEvents = false;
  let sawResponsesCompleted = false;
  let sawOutputTextDone = false;
  let sawChatChunks = false;
  let sawChatFinishStop = false;
  let sawMalformedDataFrame = false;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentEvent = "";
      continue;
    }
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith("data:")) continue;
    sawAnyDataLine = true;
    const ev = currentEvent.trim().toLowerCase();
    const payload = line.slice(5).trim();
    if (!payload) {
      if (ev === "error" || ev === "response.failed") {
        streamError ??= ev;
      } else if (ev === "response.incomplete") {
        incompleteReason ??= "incomplete";
      } else if (ev === "response.cancelled") {
        incompleteReason ??= "cancelled";
      }
      continue;
    }
    if (payload === "[DONE]") {
      sawDone = true;
      continue;
    }
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!isRow(parsed)) {
        if (ev === "error" || ev === "response.failed") {
          streamError ??= typeof parsed === "string" && parsed.trim() ? parsed.trim() : payload;
        } else if (ev === "response.incomplete") {
          incompleteReason ??= typeof parsed === "string" && parsed.trim() ? parsed.trim() : "incomplete";
        } else if (ev === "response.cancelled") {
          incompleteReason ??= "cancelled";
        } else {
          sawMalformedDataFrame = true;
        }
        continue;
      }

      const payloadType = typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : "";
      const respObj = isRow(parsed.response) ? parsed.response : undefined;
      if (ev.startsWith("response.") || payloadType.startsWith("response.")) {
        sawResponsesEvents = true;
      }

      const statusCheck = inspectPayloadErrorOrIncomplete(parsed, ev, false);
      if (statusCheck.streamError) {
        streamError ??= statusCheck.streamError;
        continue;
      }
      if (statusCheck.incompleteReason) {
        incompleteReason ??= statusCheck.incompleteReason;
        continue;
      }

      if (
        (payloadType === "response.output_text.delta" || ev === "response.output_text.delta") &&
        typeof parsed.delta === "string"
      ) {
        deltas.push(parsed.delta);
        continue;
      }
      if (payloadType === "response.output_text.done" || ev === "response.output_text.done") {
        sawOutputTextDone = true;
        if (typeof parsed.text === "string" && parsed.text) {
          outputTextDoneParts.push(parsed.text);
        }
        continue;
      }
      if (payloadType === "response.completed" || ev === "response.completed") {
        const respStatus =
          respObj && typeof respObj.status === "string" ? respObj.status.trim().toLowerCase() : "";
        const topStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
        if ((respStatus && respStatus !== "completed") || (topStatus && topStatus !== "completed")) {
          incompleteReason ??= respStatus || topStatus;
          continue;
        }
        sawResponsesCompleted = true;
        const full = extractResponsesJsonText(respObj ?? parsed);
        if (full.trim()) completedFullText = full;
        continue;
      }
      if (Array.isArray(parsed.choices)) {
        sawChatChunks = true;
        const chatStatus = inspectChatChoicesStatus(parsed.choices);
        if (chatStatus.streamError) {
          streamError ??= chatStatus.streamError;
          continue;
        }
        if (chatStatus.incompleteReason) {
          incompleteReason ??= chatStatus.incompleteReason;
          continue;
        }
        if (chatStatus.sawFinish) {
          sawChatFinishStop = true;
        }
        const piece = extractChatCompletionsJsonText(parsed);
        if (piece) deltas.push(piece);
      }
    } catch (err) {
      void err;
      if (ev === "error" || ev === "response.failed") {
        streamError ??= payload || ev;
      } else if (ev === "response.incomplete") {
        incompleteReason ??= payload || "incomplete";
      } else if (ev === "response.cancelled") {
        incompleteReason ??= "cancelled";
      } else {
        sawMalformedDataFrame = true;
      }
    }
  }

  if (streamError) {
    return { text: "", streamError };
  }
  if (incompleteReason) {
    return { text: "", incompleteReason };
  }
  if (failedWholeJsonParse && !sawAnyDataLine) {
    return { text: "", truncatedMessage: STREAM_TRUNCATED_MESSAGE };
  }
  if (sawMalformedDataFrame) {
    return { text: "", truncatedMessage: STREAM_TRUNCATED_MESSAGE };
  }

  const doneText = outputTextDoneParts.join("");
  const deltaText = deltas.join("");
  const text = completedFullText.trim()
    ? completedFullText
    : doneText.trim()
      ? doneText
      : deltaText;

  if (!text.trim()) {
    return { text: "" };
  }

  const isResponsesStream = protocol === "responses" && (sawResponsesEvents || !sawChatChunks);
  const hasCompletionSignal = isResponsesStream
    ? sawResponsesCompleted || sawOutputTextDone
    : sawChatFinishStop || sawDone;
  if (!hasCompletionSignal) {
    return { text: "", truncatedMessage: STREAM_TRUNCATED_MESSAGE };
  }

  return { text };
}

export function extractVerifyProbeText(
  protocol: "responses" | "chat_completions",
  rawBody: string,
): string {
  return inspectVerifyProbeBody(protocol, rawBody).text;
}

function prefersResponsesWire(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return /^(?:gpt-[56]|o1\b|o3\b|o4\b|codex\b)|\/(?:gpt-[56]|o1\b|o3\b|o4\b|codex\b)/.test(lower);
}

type SingleBlindProbeAttempt = {
  status: number;
  ok: boolean;
  text: string;
  errorText?: string;
  rawErrorText?: string;
  failureKind?: "http" | "stream_error" | "incomplete" | "empty_response";
};

async function executeSingleBlindProbe(params: {
  baseUrl: string;
  modelId: string;
  apiKey: string | undefined;
  defaultHeaders?: Record<string, string>;
  probe: ModelBlindProbeDefinition;
  protocol: "responses" | "chat_completions";
  fetchFn: typeof fetch;
  timeoutMs?: number;
  includeReasoningEffort?: boolean;
  onEndpointReachable?: () => void;
}): Promise<SingleBlindProbeAttempt> {
  const {
    baseUrl,
    modelId,
    apiKey,
    defaultHeaders,
    probe,
    protocol,
    fetchFn,
    timeoutMs,
    includeReasoningEffort = false,
    onEndpointReachable,
  } = params;
  const isResponses = protocol === "responses";
  const endpoint = isResponses ? `${baseUrl}/responses` : `${baseUrl}/chat/completions`;
  const payload = isResponses
    ? {
        model: modelId,
        stream: true,
        max_output_tokens: probe.maxOutputTokens,
        ...(includeReasoningEffort ? { reasoning: { effort: "low" } } : {}),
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
    ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });

  if (response.status !== 404 && response.status !== 405) {
    onEndpointReachable?.();
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (err) {
    if (!response.ok) {
      const detail = err instanceof Error ? err.message : String(err ?? "response body read failed");
      throw new Error(`HTTP ${response.status}（读取错误响应体中断：${detail}）`);
    }
    throw err;
  }

  if (!response.ok) {
    return {
      status: response.status,
      ok: false,
      text: "",
      rawErrorText: rawText,
      errorText: sanitizeErrorText(rawText, apiKey, `HTTP ${response.status}`),
      failureKind: "http",
    };
  }

  const inspected = inspectVerifyProbeBody(protocol, rawText);
  if (inspected.streamError) {
    const safeStreamErr = sanitizeErrorText(inspected.streamError, apiKey, "上游流式响应返回错误");
    return {
      status: response.status,
      ok: false,
      text: "",
      errorText: safeStreamErr,
      failureKind: "stream_error",
    };
  }
  if (inspected.truncatedMessage) {
    return {
      status: response.status,
      ok: false,
      text: "",
      errorText: sanitizeErrorText(inspected.truncatedMessage, apiKey, STREAM_TRUNCATED_MESSAGE),
      failureKind: "incomplete",
    };
  }
  if (inspected.incompleteReason) {
    const safeReason = sanitizeErrorText(inspected.incompleteReason, apiKey, "incomplete");
    return {
      status: response.status,
      ok: false,
      text: "",
      errorText: `上游响应未完整结束（incomplete: ${safeReason}），未完成验真`,
      failureKind: "incomplete",
    };
  }
  if (!inspected.text.trim()) {
    return {
      status: response.status,
      ok: false,
      text: "",
      errorText: "上游返回空响应（未产出可评估正文，未完成验真）",
      failureKind: "empty_response",
    };
  }

  return {
    status: response.status,
    ok: true,
    text: redactVerifyOutputFull(inspected.text, apiKey),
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
  const timeoutMs = normalizeOptionalTimeoutMs(opts?.timeoutMs);
  let sendResponsesReasoningEffort = true;
  const totalStarted = Date.now();
  const evalResults: ModelBlindProbeEval[] = [];
  let requestFailureCount = 0;
  let outputFailCount = 0;
  let outputSuspectCount = 0;

  for (const probe of selectedProbes) {
    if (evalResults.length) checkBilling();
    const probeStarted = Date.now();
    const runProbeOnce = async (
      protocol: "responses" | "chat_completions",
      onProtocolConfirmed?: () => void,
    ) => {
      const usedReasoning = protocol === "responses" && sendResponsesReasoningEffort;
      let attempt = await executeSingleBlindProbe({
        baseUrl,
        modelId,
        apiKey: chosenSecret,
        defaultHeaders: provider.defaultHeaders,
        probe,
        protocol,
        fetchFn,
        timeoutMs,
        includeReasoningEffort: usedReasoning,
        onEndpointReachable: onProtocolConfirmed,
      });
      if (
        !attempt.ok &&
        attempt.failureKind === "http" &&
        usedReasoning &&
        isReasoningParamRejected(attempt.status, attempt.rawErrorText)
      ) {
        sendResponsesReasoningEffort = false;
        checkBilling();
        attempt = await executeSingleBlindProbe({
          baseUrl,
          modelId,
          apiKey: chosenSecret,
          defaultHeaders: provider.defaultHeaders,
          probe,
          protocol,
          fetchFn,
          timeoutMs,
          includeReasoningEffort: false,
        });
      }
      return attempt;
    };
    try {
      let res = await runProbeOnce(activeProtocol);
      if (
        !res.ok &&
        res.failureKind === "http" &&
        allowProtocolFallback &&
        (res.status === 404 || res.status === 405)
      ) {
        const alternate: "responses" | "chat_completions" =
          activeProtocol === "responses" ? "chat_completions" : "responses";
        allowProtocolFallback = false;
        checkBilling();
        const altRes = await runProbeOnce(alternate, () => {
          activeProtocol = alternate;
        });
        if (activeProtocol === alternate) {
          res = altRes;
        }
      } else {
        allowProtocolFallback = false;
      }

      const latencyMs = Math.max(0, Date.now() - probeStarted);
      if (!res.ok) {
        requestFailureCount += 1;
        const safeErr = (res.errorText ?? "").trim() || `HTTP ${res.status}`;
        let summaryText: string;
        let checkLabel: string;
        let checkDetail: string;
        if (res.failureKind === "stream_error") {
          summaryText = `上游流式响应报错（未完成验真）：${safeErr}`;
          checkLabel = "上游流式响应";
          checkDetail = safeErr;
        } else if (res.failureKind === "incomplete") {
          summaryText = safeErr;
          checkLabel = "上游流式响应";
          checkDetail = safeErr;
        } else if (res.failureKind === "empty_response") {
          summaryText = safeErr;
          checkLabel = "上游响应内容";
          checkDetail = safeErr;
        } else {
          summaryText = `上游请求失败 (HTTP ${res.status}，未完成验真): ${safeErr}`;
          checkLabel = "上游响应状态";
          checkDetail = `HTTP ${res.status}: ${safeErr}`;
        }
        evalResults.push({
          probeId: probe.id,
          title: probe.title,
          passed: false,
          score: 0,
          verdict: "fail",
          summary: summaryText,
          checks: [{ label: checkLabel, ok: false, detail: checkDetail }],
          latencyMs,
          error: safeErr,
        });
        continue;
      }

      const evaluated = evaluateBlindProbeOutput(probe, res.text);
      if (evaluated.verdict === "fail") {
        outputFailCount += 1;
      } else if (evaluated.verdict === "suspect") {
        outputSuspectCount += 1;
      }
      evalResults.push({
        ...evaluated,
        outputPreview: evaluated.outputPreview
          ? redactVerifyOutputFull(evaluated.outputPreview, chosenSecret)
          : undefined,
        latencyMs,
      });
    } catch (err) {
      if (isRow(err) && err.code === API_KEY_PAID_CONSENT_REQUIRED) throw err;
      requestFailureCount += 1;
      const latencyMs = Math.max(0, Date.now() - probeStarted);
      const safeErr = sanitizeErrorText(
        err instanceof Error ? err.message : String(err ?? "探针请求异常"),
        chosenSecret,
        "探针请求异常",
      );
      evalResults.push({
        probeId: probe.id,
        title: probe.title,
        passed: false,
        score: 0,
        verdict: "fail",
        summary: `探针请求中断/网络异常（未完成验真）：${safeErr}`,
        checks: [{ label: "网络与流式读取", ok: false, detail: safeErr }],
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
  let summary: string;
  if (overallVerdict === "pass") {
    summary = `模型「${modelId}」全部 ${evalResults.length} 项盲测探针通过（均分 ${avgScore} 分，耗时 ${totalLatencyMs}ms）`;
  } else if (overallVerdict === "suspect") {
    summary = `模型「${modelId}」盲测存在存疑项（均分 ${avgScore} 分），建议查看探针输出复核`;
  } else if (outputFailCount === 0) {
    summary =
      outputSuspectCount > 0
        ? `模型「${modelId}」有 ${requestFailureCount} 项探针请求异常/中断（未完成验真），另有 ${outputSuspectCount} 项输出存疑，请检查网络或上游渠道后重试`
        : `模型「${modelId}」有 ${requestFailureCount}/${evalResults.length} 项探针请求异常/中断（未完成验真），请检查网络或上游渠道后重试`;
  } else if (requestFailureCount > 0) {
    summary = `模型「${modelId}」有 ${outputFailCount} 项模型输出未达标（疑似降级/掺假），另有 ${requestFailureCount} 项探针请求异常/中断（未完成验真），请查看探针详情并检查上游渠道后复核`;
  } else {
    summary = `模型「${modelId}」有 ${outputFailCount}/${evalResults.length} 项模型输出未达标（疑似降级/掺假，均分 ${avgScore} 分），建议查看探针输出复核`;
  }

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
