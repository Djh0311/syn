import { isRow, type Row } from "../infra/gateway/storage";
import type { LennyProtocolKind } from "../shared/contracts/lenny";

const MODEL_UNAVAILABLE_CODE_RE =
  /model[_ -]?not[_ -]?found|channel[_ -]?not[_ -]?found|no[_ -]?available[_ -]?(?:channel|model|distributor|provider)/i;
const MODEL_UNAVAILABLE_RE =
  /model[_ -]?not[_ -]?found|channel[_ -]?not[_ -]?found|no[_ -]?available[_ -]?(?:channel|model|distributor|provider)|(?:invalid|unknown)\s+model\b|\bmodel\b(?:\s+['"`]?[\w.:/-]+['"`]?)?\s+(?:not\s+found|does\s+not\s+exist|doesn['’]?t\s+exist|is\s+not\s+supported|not\s+supported|is\s+unavailable|unavailable|is\s+invalid)\b|\b(?:does\s+not\s+exist|doesn['’]?t\s+exist)\b[\s\S]{0,80}\bmodel\b|\bno\s+available\s+(?:channel|channels|distributor|model|provider)s?\b|无可用渠道|没有可用渠道|(?:模型|当前分组|该模型)[\s\S]{0,40}(?:不存在|无可用渠道|未配置|不可用|不支持)/i;
const CLIENT_BAD_REQUEST_CODE_RE =
  /(?:^|[\s_-])(?:invalid[_ -]?request(?:[_ -]?error)?|invalid[_ -]?param(?:eter)?|bad[_ -]?request|context[_ -]?(?:length|window)(?:[_ -]?exceeded)?|unsupported[_ -]?param(?:eter)?|content[_ -]?(?:filter|policy)(?:[_ -]?violation)?|safety|moderation)(?:$|[\s_.-])/i;
const CLIENT_BAD_REQUEST_TEXT_RE =
  /invalid[_ -]?(?:request|param(?:eter)?)|unsupported[_ -]?param(?:eter)?|unknown[_ -]?param(?:eter)?|missing[_ -]?required[_ -]?param(?:eter)?|context[_ -]?(?:length|window)|maximum\s+context\s+length|content[_ -]?(?:filter|policy)|safety|moderation|bad[_ -]?request/i;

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
  if (codeStr && MODEL_UNAVAILABLE_CODE_RE.test(codeStr)) return true;
  const combined = `${opts?.errorText ?? ""}\n${opts?.rawBody ?? ""}`.trim();
  if (!combined) return false;
  if (CLIENT_BAD_REQUEST_TEXT_RE.test(combined)) return false;
  return MODEL_UNAVAILABLE_RE.test(combined);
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

export interface ClassifiedApiKeyFailure {
  effectiveStatus: number;
  upstreamCode: string | number | undefined;
  modelNotFound: boolean;
  endpointUnsupported: boolean;
  clientBadRequest: boolean;
  retryable: boolean;
  penalize: boolean;
}

/** Single shared upstream failure classifier used by both streaming SSE failover and non-streaming/accounting paths. */
export function classifyApiKeyUpstreamFailure(params: {
  status?: number;
  upstreamCode?: string | number;
  errorType?: string;
  errorText?: string;
  rawBody?: string;
  protocol: LennyProtocolKind;
}): ClassifiedApiKeyFailure {
  const rawStatus =
    typeof params.status === "number" && Number.isInteger(params.status) && params.status >= 400 && params.status <= 599
      ? params.status
      : undefined;
  const codeStr = params.upstreamCode !== undefined ? String(params.upstreamCode).trim() : "";
  const typeStr = params.errorType?.trim() ?? "";
  const effectiveCode = codeStr || typeStr || undefined;
  const diag = {
    upstreamCode: effectiveCode,
    errorText: params.errorText,
    rawBody: params.rawBody,
  };
  const codeAndType = `${codeStr} ${typeStr}`.trim();
  const combined = `${codeAndType} ${params.errorText ?? ""} ${params.rawBody ?? ""}`.trim();

  // 1) Explicit structured model/channel unavailable code always takes precedence (even when type="invalid_request_error").
  if (codeAndType && MODEL_UNAVAILABLE_CODE_RE.test(codeAndType)) {
    return {
      effectiveStatus: 404,
      upstreamCode: effectiveCode ?? "model_not_found",
      modelNotFound: true,
      endpointUnsupported: false,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  // 2) Explicit client bad-request / invalid-parameter errors take precedence over text-based 404/model guessing,
  //    even when the upstream omits a numeric HTTP status code (e.g. SSE error frames).
  const isClientBadRequestCode = Boolean(codeAndType) && CLIENT_BAD_REQUEST_CODE_RE.test(codeAndType);
  const isClientBadRequestText = CLIENT_BAD_REQUEST_TEXT_RE.test(combined);
  if (isClientBadRequestText || isClientBadRequestCode || rawStatus === 400 || rawStatus === 422) {
    if (
      (rawStatus === 400 || rawStatus === 422) &&
      !isClientBadRequestCode &&
      !isClientBadRequestText &&
      MODEL_UNAVAILABLE_RE.test(params.errorText ?? "")
    ) {
      return {
        effectiveStatus: 404,
        upstreamCode: effectiveCode ?? "model_not_found",
        modelNotFound: true,
        endpointUnsupported: false,
        clientBadRequest: false,
        retryable: true,
        penalize: true,
      };
    }
    return {
      effectiveStatus: rawStatus ?? 400,
      upstreamCode: effectiveCode ?? "invalid_request_error",
      modelNotFound: false,
      endpointUnsupported: false,
      clientBadRequest: true,
      retryable: false,
      penalize: false,
    };
  }

  // 3) Text-based model-not-found detection (only after explicit client bad-request checks).
  if ((rawStatus === undefined || rawStatus === 404) && isModelLevelNotFoundFailure(404, diag)) {
    return {
      effectiveStatus: 404,
      upstreamCode: effectiveCode ?? "model_not_found",
      modelNotFound: true,
      endpointUnsupported: false,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  // 4) Responses endpoint unsupported detection.
  if (
    params.protocol === "openai-responses" &&
    (rawStatus === 404 || rawStatus === 405 || rawStatus === undefined) &&
    isResponsesEndpointUnsupportedFailure(rawStatus ?? 404, diag)
  ) {
    return {
      effectiveStatus: rawStatus ?? 404,
      upstreamCode: effectiveCode ?? "unsupported_endpoint",
      modelNotFound: false,
      endpointUnsupported: true,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  if (rawStatus === 401 || rawStatus === 402 || rawStatus === 403) {
    return {
      effectiveStatus: rawStatus,
      upstreamCode: effectiveCode,
      modelNotFound: false,
      endpointUnsupported: false,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  if (
    rawStatus === 429 ||
    (rawStatus === undefined &&
      /rate[_ -]?limit|too[_ -]?many[_ -]?requests|concurr|overload|capacity|并发|饱和|限流|繁忙|过载/i.test(combined))
  ) {
    return {
      effectiveStatus: rawStatus ?? 429,
      upstreamCode: effectiveCode,
      modelNotFound: false,
      endpointUnsupported: false,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  if (
    rawStatus === undefined &&
    (/(?:invalid[_ -]?api[_ -]?key|authentication[_ -]?error|permission[_ -]?error|unauthorized|forbidden|invalid[_ -]?token|token[_ -]?expired|auth[_ -]?expired|unauthenticated|insufficient[_ -]?quota|billing[_ -]?hard[_ -]?limit)/i.test(
      codeAndType,
    ) ||
      /incorrect api key|invalid api key|unauthorized|forbidden|authentication failed/i.test(combined))
  ) {
    const inferredAuthStatus = /permission|forbidden/i.test(combined)
      ? 403
      : /insufficient[_ -]?quota|billing/i.test(combined)
        ? 402
        : 401;
    return {
      effectiveStatus: inferredAuthStatus,
      upstreamCode: effectiveCode,
      modelNotFound: false,
      endpointUnsupported: false,
      clientBadRequest: false,
      retryable: true,
      penalize: true,
    };
  }

  const effectiveStatus = rawStatus ?? 502;
  const retryable = isRetryableApiKeyFailureStatus(effectiveStatus);
  return {
    effectiveStatus,
    upstreamCode: effectiveCode,
    modelNotFound: false,
    endpointUnsupported: false,
    clientBadRequest: false,
    retryable,
    penalize: retryable,
  };
}

export function isRetryableStreamError(
  error: { code: string; type?: string; status?: number; message: string },
  protocol: LennyProtocolKind = "openai-responses",
): boolean {
  return classifyApiKeyUpstreamFailure({
    status: error.status,
    upstreamCode: error.code,
    errorType: error.type,
    errorText: error.message,
    rawBody: error.message,
    protocol,
  }).retryable;
}

const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
function content(value: unknown): boolean {
  if (nonempty(value)) return true;
  return Array.isArray(value) && value.some(part => isRow(part) && (
    nonempty(part.text) || nonempty(part.refusal) || nonempty(part.thinking) ||
    /^(?:image|output_image|audio|output_audio|file|computer_call|tool_use)$/.test(String(part.type))
  ));
}
function item(value: unknown): boolean {
  return isRow(value) && (
    content(value.content) || content(value.summary) || nonempty(value.text) || nonempty(value.refusal) ||
    (value.type === "reasoning" && nonempty(value.encrypted_content)) ||
    /(?:^|_)(?:call|call_output)$/.test(String(value.type)) || value.type === "tool_use"
  );
}
function delta(value: Row): boolean {
  return content(value.content) || nonempty(value.text) || nonempty(value.reasoning_content) ||
    nonempty(value.reasoning) || nonempty(value.thinking) || nonempty(value.partial_json) ||
    nonempty(value.refusal) || (Array.isArray(value.tool_calls) && value.tool_calls.length > 0) || isRow(value.function_call);
}

const RESPONSES_SUBSTANTIVE_CALL_EVENT_RE =
  /^response\.(?:custom_tool_call_input\.(?:delta|done)|(?:web_search_call|file_search_call|code_interpreter_call|code_interpreter_call_code|mcp_call|mcp_call_arguments|mcp_list_tools|image_generation_call|computer_call|shell_call|local_shell_call|apply_patch_call)\.[a-z0-9_]+|[a-z0-9_]*_call(?:_[a-z0-9_]+)?\.(?:in_progress|searching|interpreting|generating|partial_image|delta|done|completed|failed))$/;

export function hasDeliverablePayload(payload: Row, event: string, protocol: LennyProtocolKind): boolean {
  const type = nonempty(payload.type) ? payload.type : event;
  if (Array.isArray(payload.choices) && payload.choices.some(choice => isRow(choice) && (
    (isRow(choice.delta) && delta(choice.delta)) || (isRow(choice.message) && delta(choice.message)) || nonempty(choice.text)
  ))) return true;
  if (protocol === "openai-responses") {
    if (RESPONSES_SUBSTANTIVE_CALL_EVENT_RE.test(type)) return true;
    if (/^response\.output_item\.(?:added|done)$/.test(type)) {
      if (isRow(payload.item) && nonempty(payload.item.type) && payload.item.type !== "reasoning" && payload.item.type !== "message") return true;
      if (item(payload.item)) return true;
    }
    if (/^response\.(?:output_text|refusal|reasoning(?:_text|_summary_text)?|function_call_arguments|.*_call.*)\.delta$/.test(type) &&
        (nonempty(payload.delta) || isRow(payload.delta))) return true;
    if (/^response\.content_part\.(?:added|done)$/.test(type) && item(payload.part)) return true;
    if (/^response\.(?:output_text|refusal|reasoning_text|reasoning_summary_text|function_call_arguments)\.done$/.test(type) &&
        (nonempty(payload.text) || nonempty(payload.arguments) || nonempty(payload.refusal))) return true;
    // Creation events can include metadata but do not deliver the response's output.
    if (!/^response\.(?:created|in_progress)$/.test(type)) {
      const response = isRow(payload.response) ? payload.response : payload;
      if (nonempty(response.output_text)) return true;
      if (Array.isArray(response.output) && response.output.some(entry =>
        (isRow(entry) && nonempty(entry.type) && entry.type !== "reasoning" && entry.type !== "message") || item(entry))) return true;
    }
  }
  return (type === "content_block_delta" && isRow(payload.delta) && delta(payload.delta)) ||
    (type === "content_block_start" && item(payload.content_block));
}
