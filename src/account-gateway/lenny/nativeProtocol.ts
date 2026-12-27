import type { LennyProtocolKind } from "../../shared/contracts/lenny";
import type { ErrorCause } from "../../shared/errorEnvelope";
import { isAdaptiveAnthropicModel, requiresAnthropicNoTemperature } from "../../shared/modelEfforts";
import type { QuotaAccount } from "../../shared/protocol";
import { modelWindows } from "../../infra/gateway/ssot";
import type { Row } from "../../infra/gateway/storage";

export { isAdaptiveAnthropicModel };

export interface NativeProtocolMatch {
  protocol: LennyProtocolKind;
  upstreamPath: string;
  pathModelId?: string;
  pathAction?: string;
  streamAction?: boolean;
  search?: string;
}

export interface NativeProtocolMeta {
  protocol: LennyProtocolKind;
  requestedModel: string;
  stream: boolean;
  requiresImage: boolean;
  requiredOutputTokens: number | null;
  estimatedInputTokens: number;
  requiresContextLength: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function detectNativeProtocolEndpoint(pathname: string, search = ""): NativeProtocolMatch | null {
  if (pathname === "/v1/chat/completions") {
    return { protocol: "openai-completions", upstreamPath: "/chat/completions" };
  }
  if (pathname === "/v1/messages") {
    return { protocol: "anthropic-messages", upstreamPath: "/messages" };
  }
  if (pathname === "/v1/responses") {
    return { protocol: "openai-responses", upstreamPath: "/responses" };
  }
  const gemini = /^\/v1beta\/models\/([^/:]+)(?::([^/]+))?$/.exec(pathname);
  if (gemini) {
    let pathModelId = gemini[1];
    try { pathModelId = decodeURIComponent(gemini[1]); } catch { /* keep raw segment */ }
    const pathAction = gemini[2] || "generateContent";
    const safeSearch = search && search.startsWith("?") ? search : "";
    return {
      protocol: "google-generative-ai",
      upstreamPath: `/models/${encodeURIComponent(pathModelId)}:${pathAction}${safeSearch}`,
      pathModelId,
      pathAction,
      streamAction: pathAction === "streamGenerateContent",
      search: safeSearch,
    };
  }
  return null;
}

const CLIENT_BAD_REQUEST_CODES = new Set([
  "invalid_request_error",
  "invalid_request",
  "bad_request",
  "validation_error",
  "schema_error",
  "invalid_parameter",
  "invalid_parameters",
  "invalid_param",
  "invalid_argument",
  "invalid_arguments",
  "missing_required_parameter",
  "missing_parameter",
  "missing_field",
  "invalid_value",
  "unsupported_value",
  "invalid_type",
  "type_error",
  "parse_error",
  "json_parse_error",
  "malformed_request",
  "malformed_json",
  "context_length_exceeded",
  "string_above_max_length",
  "invalid_messages",
  "invalid_prompt",
  "invalid_tools",
  "invalid_tool_choice",
]);

export function isPureClientBadRequest(status: number, cause: ErrorCause): boolean {
  if (status !== 400) return false;
  if (
    cause.category === "quota_exhausted" ||
    cause.category === "overloaded" ||
    cause.category === "login_expired" ||
    cause.category === "timeout" ||
    cause.category === "network" ||
    cause.category === "model_missing"
  ) {
    return false;
  }
  const normCode = typeof cause.code === "string" ? cause.code.trim().toLowerCase() : "";
  const hay = `${normCode} ${cause.redactedText}`.toLowerCase();
  if (
    /insufficient_quota|quota_exhausted|quota_exceeded|usage_limit|billing|credit_balance|plan_limit|monthly_limit|daily_limit|rate_limit|too_many_requests|overloaded|exhausted|depleted|配额|额度|余额/.test(hay)
  ) {
    return false;
  }
  if (
    /invalid_auth|auth_expired|unauthorized|unauthenticated|authentication_error|reauth_required|invalid_api_key|invalid_token|token_expired|invalid_grant|account_disabled|account_suspended|account_deactivated|account_unavailable|account_not_found|login_expired|登录|鉴权|令牌/.test(hay)
  ) {
    return false;
  }
  if (
    /feature_not_enabled|model_not_supported|not entitled|entitlement|plan does not include|model.*not (?:supported|available|enabled)/.test(hay)
  ) {
    return false;
  }
  if (
    cause.category === "upstream_refusal" ||
    cause.category === "unsupported_effort" ||
    cause.category === "unsupported_image" ||
    (normCode && CLIENT_BAD_REQUEST_CODES.has(normCode))
  ) {
    return true;
  }
  return (
    /\b(?:invalid_request_error|invalid_request|validation_error|schema_error|invalid_parameter|missing_required_parameter|malformed_request|context_length_exceeded|string_above_max_length|unsupported_value|invalid_value)\b/.test(
      hay,
    ) ||
    /\b(?:invalid|missing|malformed|unrecognized|unknown|unsupported)\s+(?:parameter|param|argument|field|property|schema|json|payload|request|body|messages?|prompt|role|tools?|tool_choice|temperature|top_p|max_tokens|stop|format|input|content)\b/.test(
      hay,
    ) ||
    /\b(?:must be|should be|cannot be empty|is required|exceeds maximum|maximum context length|above max length)\b/.test(hay)
  );
}

export function extractBodyExplicitEffort(body: Row): string | null {
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
    return body.reasoning_effort.trim().toLowerCase();
  }
  const outputConfig = isObj(body.output_config) ? body.output_config : undefined;
  if (typeof outputConfig?.effort === "string" && outputConfig.effort.trim()) {
    return outputConfig.effort.trim().toLowerCase();
  }
  const reasoning = isObj(body.reasoning) ? body.reasoning : undefined;
  if (typeof reasoning?.effort === "string" && reasoning.effort.trim()) {
    return reasoning.effort.trim().toLowerCase();
  }
  const genCfg = isObj(body.generationConfig) ? body.generationConfig : undefined;
  const thinkingCfg = isObj(genCfg?.thinkingConfig) ? genCfg.thinkingConfig : undefined;
  if (typeof thinkingCfg?.thinkingLevel === "string" && thinkingCfg.thinkingLevel.trim()) {
    const normalized = thinkingCfg.thinkingLevel.trim().toLowerCase();
    if (normalized && normalized !== "thinking_level_unspecified") {
      return normalized;
    }
  }
  return null;
}

export function resolveExplicitRouteEffort(opts: {
  requested: string;
  routeId: string;
  body: Row;
  routeOffers?: ReadonlyArray<{ effort?: unknown }>;
  routeGroup?: Row;
}): string | null {
  const { requested, routeId, body, routeOffers, routeGroup } = opts;
  const bodyEffort = extractBodyExplicitEffort(body);
  if (bodyEffort) return bodyEffort;
  const requestedExplicitRoute = requested === routeId && /^group\//i.test(requested);
  if (!requestedExplicitRoute) return null;
  const offerEffort = routeOffers?.find((o) => typeof o.effort === "string" && o.effort.trim())?.effort;
  if (typeof offerEffort === "string" && offerEffort.trim()) return offerEffort.trim();
  const groupEffort = typeof routeGroup?.effort === "string" && routeGroup.effort.trim() ? routeGroup.effort.trim() : null;
  if (groupEffort) return groupEffort;
  return /^group\/lenny-u-.+--([a-z0-9_-]+)$/i.exec(requested)?.[1] ?? null;
}

export function isExplicitRequestEffort(opts: {
  requested: string;
  routeId: string;
  body: Row;
  routeOffers?: ReadonlyArray<{ effort?: unknown }>;
  routeGroup?: Row;
  routeAlias?: string | null;
  effortId?: string | null;
}): boolean {
  const { requested, routeId, body, routeOffers, routeGroup, routeAlias, effortId } = opts;
  if (resolveExplicitRouteEffort({ requested, routeId, body, routeOffers, routeGroup })) return true;
  if (typeof body.effort === "string" && body.effort.trim()) return true;
  if (isObj(body.output_config) && typeof body.output_config.effort === "string" && body.output_config.effort.trim()) return true;
  if (/\[[a-z0-9_-]+\]$/i.test(requested)) return true;
  return Boolean(
    routeAlias &&
      effortId &&
      /-(?:off|none|minimal|low|medium|high|xhigh|ultra|max|thinking)$/i.test(routeAlias.replace(/^lenny(?::model)?\//i, "")),
  );
}

export function buildUpstreamPathForChoice(match: NativeProtocolMatch, upstreamModel: string): string {
  if (match.protocol !== "google-generative-ai") return match.upstreamPath;
  const action = match.pathAction || "generateContent";
  return `/models/${encodeURIComponent(upstreamModel)}:${action}${match.search ?? ""}`;
}

const VALID_ANTHROPIC_ADAPTIVE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

function normalizeAnthropicEffort(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === "default") return undefined;
  if (v === "off" || v === "none" || v === "disabled") return "off";
  if (v === "minimal") return "low";
  if (v === "thinking") return "medium";
  if (v === "ultra" || v === "extra-high" || v === "extra_high") return "xhigh";
  return VALID_ANTHROPIC_ADAPTIVE_EFFORTS.has(v) ? v : undefined;
}

function inferAnthropicEffortFromBudget(budget: unknown): string | undefined {
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) return undefined;
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  if (budget <= 24576) return "high";
  if (budget <= 32768) return "xhigh";
  return "max";
}

function normalizeGenericEffort(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === "default") return undefined;
  return v === "none" ? "off" : v;
}

export function normalizeAnthropicAdaptiveThinkingBody(
  body: Row,
  opts: {
    model: string;
    effortId?: string | null;
    nativeParams?: Record<string, unknown>;
    explicitEffort?: boolean;
  },
): Row {
  const rawThinking = body.thinking;
  const rawThinkingObj = isObj(rawThinking) ? rawThinking : undefined;
  const rawThinkingType = typeof rawThinkingObj?.type === "string" ? rawThinkingObj.type.trim().toLowerCase() : "";
  const rawOutputConfig = isObj(body.output_config) ? body.output_config : undefined;
  const rawReasoning = isObj(body.reasoning) ? body.reasoning : undefined;

  const nativeEffort = normalizeAnthropicEffort(opts.nativeParams?.effort ?? opts.nativeParams?.reasoning_effort);
  const bodyOutputEffort = normalizeAnthropicEffort(rawOutputConfig?.effort);
  const bodyTopEffort = normalizeAnthropicEffort(body.reasoning_effort ?? body.effort ?? rawReasoning?.effort);
  const choiceEffort = normalizeAnthropicEffort(opts.effortId);
  const nativeThinkingBudget = isObj(opts.nativeParams?.thinking) ? opts.nativeParams.thinking.budget_tokens : undefined;
  const budgetEffort = inferAnthropicEffortFromBudget(rawThinkingObj?.budget_tokens ?? nativeThinkingBudget);

  const adaptiveModel = isAdaptiveAnthropicModel(opts.model);
  const strictAdaptiveOnly = requiresAnthropicNoTemperature(opts.model);
  // Claude 4.6 supports both adaptive thinking (`type: "adaptive"` + `output_config.effort`)
  // and legacy `type: "enabled"` + `budget_tokens`; preserve legacy payloads when no explicit effort is sent.
  const preserveLegacy46Budget =
    rawThinkingType === "enabled" &&
    !strictAdaptiveOnly &&
    bodyOutputEffort === undefined &&
    bodyTopEffort === undefined &&
    !opts.explicitEffort;
  const adaptive = (adaptiveModel && !preserveLegacy46Budget) || rawThinkingType === "adaptive";
  const explicitlyDisabledByThinking =
    rawThinkingType === "disabled" ||
    rawThinkingType === "off" ||
    rawThinkingType === "none" ||
    rawThinking === false ||
    (typeof rawThinking === "string" && /^(?:disabled|off|none)$/i.test(rawThinking.trim()));
  const explicitlyDisabledByEffort =
    bodyOutputEffort === "off" ||
    bodyTopEffort === "off" ||
    (opts.explicitEffort && choiceEffort === "off" && !bodyOutputEffort && !bodyTopEffort);
  const hasActiveCallerEffort =
    (bodyOutputEffort !== undefined && bodyOutputEffort !== "off") ||
    (bodyTopEffort !== undefined && bodyTopEffort !== "off");

  if (!adaptive) {
    // Non-adaptive legacy Claude models: preserve { type: "enabled", budget_tokens }, only strip invalid top-level fields.
    if (
      body.effort === undefined &&
      body.reasoning_effort === undefined &&
      body.reasoning === undefined &&
      rawThinkingObj?.type !== "adaptive"
    ) {
      return body;
    }
    const out: Row = { ...body };
    delete out.effort;
    delete out.reasoning_effort;
    delete out.reasoning;
    return out;
  }

  const out: Row = { ...body };
  delete out.effort;
  delete out.reasoning_effort;
  delete out.reasoning;
  delete out.stream_options;

  if ((explicitlyDisabledByThinking && !hasActiveCallerEffort) || explicitlyDisabledByEffort) {
    if (rawThinking !== undefined || explicitlyDisabledByEffort) {
      out.thinking = { type: "disabled" };
    }
    if (rawOutputConfig) {
      const { effort: _droppedEffort, ...restOutput } = rawOutputConfig;
      if (Object.keys(restOutput).length > 0) out.output_config = restOutput;
      else delete out.output_config;
    }
    delete out.temperature;
    delete out.top_p;
    delete out.top_k;
    return out;
  }

  const shouldEnableAdaptive =
    rawThinking !== undefined ||
    bodyOutputEffort !== undefined ||
    bodyTopEffort !== undefined ||
    Boolean(opts.explicitEffort && (choiceEffort || nativeEffort)) ||
    (nativeEffort !== undefined && nativeEffort !== "off") ||
    (choiceEffort !== undefined && choiceEffort !== "off");

  if (!shouldEnableAdaptive) {
    return out;
  }

  const resolvedEffort =
    (bodyOutputEffort && bodyOutputEffort !== "off" ? bodyOutputEffort : undefined) ??
    (bodyTopEffort && bodyTopEffort !== "off" ? bodyTopEffort : undefined) ??
    (opts.explicitEffort ? (choiceEffort && choiceEffort !== "off" ? choiceEffort : nativeEffort && nativeEffort !== "off" ? nativeEffort : undefined) : undefined) ??
    budgetEffort ??
    (choiceEffort && choiceEffort !== "off" ? choiceEffort : undefined) ??
    (nativeEffort && nativeEffort !== "off" ? nativeEffort : undefined) ??
    "medium";

  out.thinking = { type: "adaptive" };
  out.output_config = { ...(rawOutputConfig ?? {}), effort: resolvedEffort };
  delete out.temperature;
  delete out.top_p;
  delete out.top_k;
  return out;
}

export function translateGatewayRequestBody(opts: {
  protocol: LennyProtocolKind;
  source: string;
  model: string;
  body: Row;
  effortId?: string | null;
  nativeParams?: Record<string, unknown>;
  serviceTier?: string | null;
  explicitEffort?: boolean;
  usageCapable?: boolean;
}): Row {
  const { protocol, source, model, body, effortId = null, nativeParams = {}, serviceTier = null, explicitEffort = false, usageCapable = false } = opts;

  if (protocol === "anthropic-messages") {
    return normalizeAnthropicAdaptiveThinkingBody(body, { model, effortId, nativeParams, explicitEffort });
  }

  if (protocol === "openai-responses") {
    const rawReasoning = isObj(body.reasoning) ? body.reasoning : undefined;
    const hasExplicitReasoningEffort =
      typeof rawReasoning?.effort === "string" && rawReasoning.effort.trim().length > 0;
    const rawEffort = normalizeGenericEffort(
      (hasExplicitReasoningEffort ? rawReasoning?.effort : undefined) ??
        body.reasoning_effort ??
        body.effort ??
        (explicitEffort ? (effortId ?? nativeParams.effort ?? nativeParams.reasoning_effort) : undefined),
    );
    const hasConflictingFields =
      body.thinking !== undefined || body.reasoning_effort !== undefined || body.effort !== undefined;
    const needsExplicitEffortInjection =
      explicitEffort && Boolean(rawEffort) && rawEffort !== "off" && !hasExplicitReasoningEffort;
    const shouldApplyServiceTier =
      Boolean(serviceTier) && !Object.hasOwn(body, "service_tier") && serviceTier !== "standard";

    if (!hasConflictingFields && !needsExplicitEffortInjection && !shouldApplyServiceTier) {
      return body;
    }
    const out: Row = { ...body };
    delete out.thinking;
    delete out.reasoning_effort;
    delete out.effort;
    if (rawEffort === "off") {
      if (rawReasoning) {
        const { effort: _dropped, ...rest } = rawReasoning;
        if (Object.keys(rest).length > 0) out.reasoning = rest;
        else delete out.reasoning;
      }
    } else if (rawEffort && (hasConflictingFields || explicitEffort)) {
      out.reasoning = { ...(rawReasoning ?? {}), effort: rawEffort };
    }
    if (shouldApplyServiceTier && serviceTier) {
      out.service_tier = serviceTier;
    }
    return out;
  }

  if (protocol !== "openai-completions") {
    return body;
  }

  const streamOptions = body.stream_options;
  const outgoing =
    body.stream === true &&
    usageCapable &&
    (!Object.hasOwn(body, "stream_options") || (isObj(streamOptions) && !Object.hasOwn(streamOptions, "include_usage")))
      ? { ...body, stream_options: { ...(isObj(streamOptions) ? streamOptions : {}), include_usage: true } }
      : body;

  if (isAdaptiveAnthropicModel(model) && (outgoing.thinking !== undefined || outgoing.output_config !== undefined || nativeParams.thinking !== undefined)) {
    return normalizeAnthropicAdaptiveThinkingBody(outgoing, { model, effortId, nativeParams, explicitEffort });
  }

  const effectiveNative: Record<string, unknown> =
    Object.keys(nativeParams).length === 1 && typeof nativeParams.effort === "string"
      ? (source === "warp" ? {} : { reasoning_effort: nativeParams.effort })
      : nativeParams;

  const { reasoning_effort: _callerEffort, ...cleanOutgoing } = outgoing;
  return {
    ...(Object.keys(effectiveNative).length > 0 || effortId || source === "warp" ? cleanOutgoing : outgoing),
    ...effectiveNative,
    ...(Object.keys(effectiveNative).length === 0 && effortId && source !== "warp" ? { reasoning_effort: effortId } : {}),
    ...(serviceTier && !Object.hasOwn(cleanOutgoing, "service_tier") && serviceTier !== "standard" ? { service_tier: serviceTier } : {}),
  };
}

function hasImagePart(part: unknown): boolean {
  if (!isObj(part)) return false;
  const t = String(part.type ?? "");
  if (/image|input_image/i.test(t) || typeof part.image === "string" || typeof part.image_url === "string" || isObj(part.image_url)) {
    return true;
  }
  const inline = isObj(part.inlineData) ? part.inlineData : isObj(part.inline_data) ? part.inline_data : null;
  if (inline) {
    const inlineMime = String(inline.mimeType ?? inline.mime_type ?? "").trim();
    if (!inlineMime || /^image\//i.test(inlineMime)) return true;
  }
  const fileData = isObj(part.fileData) ? part.fileData : isObj(part.file_data) ? part.file_data : null;
  const mime = fileData ? String(fileData.mimeType ?? fileData.mime_type ?? "") : "";
  return Boolean(fileData && /^image\//i.test(mime));
}

function detectImageRequirement(body: Row): boolean {
  const lists = [body.messages, body.input, body.contents];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (hasImagePart(item)) return true;
      if (!isObj(item)) continue;
      for (const arr of [item.content, item.parts]) {
        if (Array.isArray(arr) && arr.some(hasImagePart)) return true;
      }
    }
  }
  return false;
}

const INLINE_IMAGE_CHAR_ESTIMATE = 4_000;
const DATA_IMAGE_BASE64_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;

function estimateNodeChars(node: unknown, seen: WeakSet<object>, inlineImageData = false): number {
  if (node === null || node === undefined) return 0;
  if (typeof node === "string") {
    return inlineImageData || DATA_IMAGE_BASE64_RE.test(node) ? INLINE_IMAGE_CHAR_ESTIMATE : node.length + 2;
  }
  if (typeof node === "number" || typeof node === "boolean") return String(node).length;
  if (typeof node !== "object" || seen.has(node)) return 0;
  seen.add(node);
  if (Array.isArray(node)) {
    let total = 2;
    for (const item of node) total += estimateNodeChars(item, seen, false) + 1;
    return total;
  }
  const obj = node as Record<string, unknown>;
  const mime = String(obj.mimeType ?? obj.mime_type ?? obj.media_type ?? "").trim();
  const isBase64ImageObj =
    inlineImageData ||
    (obj.type === "base64" && (!mime || /^image\//i.test(mime))) ||
    (/^image\//i.test(mime) && typeof obj.data === "string");
  let total = 2;
  for (const [k, v] of Object.entries(obj)) {
    total += k.length + 4;
    if (k === "b64_json" && typeof v === "string") {
      total += INLINE_IMAGE_CHAR_ESTIMATE;
    } else if ((k === "inlineData" || k === "inline_data") && isObj(v)) {
      const inlineMime = String(v.mimeType ?? v.mime_type ?? "").trim();
      total += estimateNodeChars(v, seen, !inlineMime || /^image\//i.test(inlineMime));
    } else {
      total += estimateNodeChars(v, seen, isBase64ImageObj && k === "data");
    }
  }
  return total;
}

function estimatePayloadChars(body: Row): number {
  const seen = new WeakSet<object>();
  let chars = 0;
  for (const field of [body.system, body.instructions, body.messages, body.input, body.contents]) {
    if (typeof field === "string") chars += DATA_IMAGE_BASE64_RE.test(field) ? INLINE_IMAGE_CHAR_ESTIMATE : field.length;
    else if (field !== undefined) chars += estimateNodeChars(field, seen);
  }
  return chars;
}

const DEFAULT_CONTEXT_OUTPUT_RESERVE = 4_096;

export function extractNativeProtocolMeta(
  match: NativeProtocolMatch,
  body: Row,
  headers?: Record<string, string | string[] | undefined>,
): NativeProtocolMeta {
  const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : (match.pathModelId ?? "");
  const genCfg = isObj(body.generationConfig) ? body.generationConfig : undefined;
  const requiredOutputTokens = [body.max_completion_tokens, body.max_tokens, body.max_output_tokens, genCfg?.maxOutputTokens]
    .find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0) ?? null;

  const rawCtxHeader = headers?.["x-syn-required-context"] ?? headers?.["x-syn-min-context"];
  const ctxHeaderStr = Array.isArray(rawCtxHeader) ? rawCtxHeader[0] : rawCtxHeader;
  const explicitCtx = typeof ctxHeaderStr === "string" && /^\d+$/.test(ctxHeaderStr.trim()) ? Number(ctxHeaderStr.trim()) : null;
  const estimatedInputTokens = Math.ceil(estimatePayloadChars(body) / 4);
  const outputReserve = requiredOutputTokens !== null ? Math.min(requiredOutputTokens, DEFAULT_CONTEXT_OUTPUT_RESERVE) : 0;
  const estTokens = estimatedInputTokens > 0 ? estimatedInputTokens + outputReserve : 0;
  const requiresContextLength = explicitCtx && explicitCtx > 0 ? explicitCtx : estTokens > 0 ? estTokens : null;

  return {
    protocol: match.protocol,
    requestedModel,
    stream: body.stream === true || match.streamAction === true,
    requiresImage: detectImageRequirement(body),
    requiredOutputTokens,
    estimatedInputTokens,
    requiresContextLength,
  };
}

const VALID_LENNY_PROTOCOLS: ReadonlySet<string> = new Set<LennyProtocolKind>([
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
]);

function normalizeProtocolString(value: unknown): LennyProtocolKind | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return VALID_LENNY_PROTOCOLS.has(trimmed) ? (trimmed as LennyProtocolKind) : undefined;
}

/**
 * Extracts exact native wire protocol from plugin model metadata (`raw.protocol`,
 * `raw.provider.{npm,api}`, `raw.api.{npm,url}`). Returns `undefined` when the
 * plugin did not declare wire metadata on the model entry.
 */
export function extractOfferProtocolFromMetadata(raw: Row | undefined): LennyProtocolKind | undefined {
  if (!isObj(raw)) return undefined;
  const direct = normalizeProtocolString(raw.protocol) ?? normalizeProtocolString(raw.api);
  if (direct) return direct;

  const provObj = isObj(raw.provider) ? raw.provider : undefined;
  const apiObj = isObj(raw.api) ? raw.api : undefined;
  const rawNpm =
    (typeof provObj?.npm === "string" && provObj.npm.trim() ? provObj.npm.trim() : undefined) ??
    (typeof apiObj?.npm === "string" && apiObj.npm.trim() ? apiObj.npm.trim() : undefined) ??
    (typeof raw.npm === "string" && raw.npm.trim() ? raw.npm.trim() : undefined);
  const rawUrl =
    (typeof provObj?.api === "string" && provObj.api.trim() ? provObj.api.trim() : undefined) ??
    (typeof provObj?.url === "string" && provObj.url.trim() ? provObj.url.trim() : undefined) ??
    (typeof apiObj?.url === "string" && apiObj.url.trim() ? apiObj.url.trim() : undefined) ??
    (typeof apiObj?.api === "string" && apiObj.api.trim() ? apiObj.api.trim() : undefined) ??
    (typeof raw.api === "string" && /^https?:\/\//i.test(raw.api.trim()) ? raw.api.trim() : undefined);

  const npm = (rawNpm ?? "").toLowerCase();
  const url = (rawUrl ?? "").toLowerCase();
  if (!npm && !url) return undefined;

  if (npm.includes("openai-compatible")) return "openai-completions";
  if (
    npm.includes("@ai-sdk/anthropic") ||
    /\/api\/llm\/a\/v\d+(?:\/|$)/.test(url) ||
    /\/messages(?:\/|\?|$)/.test(url)
  ) {
    return "anthropic-messages";
  }
  if (
    npm.includes("@ai-sdk/google") ||
    /\/api\/llm\/g\/v\d+(?:\/|$)/.test(url) ||
    /generativelanguage\.googleapis\.com/.test(url)
  ) {
    return "google-generative-ai";
  }
  if (/(?:^|\/)@ai-sdk\/openai(?:$|@)/.test(npm) || /\/responses(?:\/|\?|$)/.test(url)) {
    return "openai-responses";
  }
  if (/fireworks|\/chat\/completions(?:\/|\?|$)/.test(url)) {
    return "openai-completions";
  }
  if (/\/api\/llm\/o\/v\d+(?:\/|$)/.test(url)) {
    const rawId = typeof raw.modelId === "string" ? raw.modelId : typeof raw.id === "string" ? raw.id : "";
    return rawId ? inferLennyModelProtocol(rawId) : "openai-responses";
  }
  return undefined;
}

/**
 * Enforces same-wire routing & failover: an offer with an explicit `protocol`
 * may only serve requests on that exact wire. Undeclared legacy/mock offers
 * stay compatible with `openai-completions`, and are blocked from non-chat wires
 * whenever at least one candidate explicitly declares the inbound wire.
 */
export function isCandidateProtocolCompatible(
  candidateProtocol: LennyProtocolKind | undefined,
  inboundProtocol: LennyProtocolKind,
  hasExplicitInboundMatch: boolean,
): boolean {
  if (candidateProtocol) return candidateProtocol === inboundProtocol;
  if (inboundProtocol === "openai-completions") return true;
  return !hasExplicitInboundMatch;
}

export function inferLennyModelProtocol(modelId: string, explicit?: LennyProtocolKind): LennyProtocolKind {
  if (explicit) return explicit;
  const bare = modelId
    .trim()
    .replace(/^lenny(?::model)?\//i, "")
    .replace(/^apikey\/(?!openrouter\/)[^/]+\//i, "")
    .toLowerCase();
  if (/^claude\b|^anthropic\//.test(bare)) return "anthropic-messages";
  if (/^gemini\b|^google\//.test(bare)) return "google-generative-ai";
  if (/^(?:gpt-[56]|o1|o3|o4|codex|grok)\b|^(?:openai\/(?:gpt-[56]|o1|o3|o4|codex)|x-?ai\/grok)\b/.test(bare)) {
    return "openai-responses";
  }
  return "openai-completions";
}

export type AccountModelQuotaStatus =
  | { kind: "exhausted"; remainingPct: 0 }
  | { kind: "available"; remainingPct: number }
  | { kind: "unlimited"; remainingPct: null }
  | { kind: "unknown"; remainingPct: null };

export type AccountQuotaLike = Pick<
  QuotaAccount,
  "windows" | "primaryRemainingPct" | "servablePct" | "bottleneckPct" | "plan" | "planLabel" | "state"
>;

function finitePct(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export type CursorQuotaPoolKind = "cursor" | "other" | "unknown";

/**
 * Classifies a requested model ID into its independent Cursor quota pool:
 * - `"cursor"`: Cursor first-party / Auto bucket (`composer*`, `cursor-*`, `auto`, `default`)
 * - `"other"`: Third-party frontier models billed against `Other Models`
 * - `"unknown"`: Unrecognized models stay unknown rather than being misattributed
 */
export function classifyCursorModelPool(modelId?: string | null): CursorQuotaPoolKind {
  if (!modelId || typeof modelId !== "string") return "unknown";
  const bare = modelId
    .trim()
    .replace(/^lenny(?::model)?\//i, "")
    .replace(/^cursor\//i, "")
    .replace(/@\d+[km]$/i, "")
    .toLowerCase();
  if (!bare) return "unknown";
  if (/^(?:auto|default|cursor-auto|auto-[a-z0-9._-]+|composer(?:[-._\d].*)?|cursor-(?:small|fast|models?|tab|pro|next)[a-z0-9._-]*)$/.test(bare)) {
    return "cursor";
  }
  if (/^(?:claude|anthropic\/|sonnet|opus|haiku|fable|gpt|openai\/|o[134](?:[-.]|$)|codex|gemini|google\/|grok|x-?ai\/|deepseek|kimi|moonshot|glm|qwen|minimax|mistral|codestral|llama|aws-bedrock|muse-|swe-)/.test(bare)) {
    return "other";
  }
  return "unknown";
}

function cursorPoolKindOfWindow(w: { id: string; label?: string; group?: string }): "cursor" | "other" | "free" | "ondemand" | "merged" {
  const hay = `${w.group ?? ""} ${w.id} ${w.label ?? ""}`.toLowerCase();
  if (/cursor\s*models?|cursor\s*模型/.test(hay)) return "cursor";
  if (/other\s*models?|其他模型/.test(hay)) return "other";
  if (/\bfree\b|免费额度/.test(hay)) return "free";
  if (/on[- ]?demand|按需额度/.test(hay)) return "ondemand";
  return "merged";
}

function resolveCursorAccountQuota(
  windows: ReturnType<typeof modelWindows>,
  modelId?: string | null,
): AccountModelQuotaStatus | null {
  const poolVals = new Map<string, { kind: ReturnType<typeof cursorPoolKindOfWindow>; values: number[]; hasInfinity: boolean }>();
  for (const w of windows) {
    const key = (w.group?.trim() || w.id).toLowerCase();
    const rec = poolVals.get(key) ?? { kind: cursorPoolKindOfWindow(w), values: [], hasInfinity: false };
    if (w.remainingPct === Infinity) rec.hasInfinity = true;
    else {
      const n = finitePct(w.remainingPct);
      if (n !== null) rec.values.push(n);
    }
    poolVals.set(key, rec);
  }
  const pools = [...poolVals.values()].map((p) => ({
    kind: p.kind,
    hasInfinity: p.hasInfinity,
    tightest: p.values.length > 0 ? Math.min(...p.values) : null,
  }));
  const knownPools = pools.filter((p) => p.tightest !== null || p.hasInfinity);
  if (!knownPools.length) return null;

  const hasSplitPools = pools.some((p) => p.kind === "cursor" || p.kind === "other");
  const onDemandPool = pools.find((p) => p.kind === "ondemand");
  const onDemandExhausted = Boolean(onDemandPool && onDemandPool.tightest !== null && onDemandPool.tightest <= 0);
  const onDemandAvailable = Boolean(
    onDemandPool && !onDemandExhausted && (onDemandPool.hasInfinity || (onDemandPool.tightest !== null && onDemandPool.tightest > 0)),
  );

  if (modelId && hasSplitPools) {
    const targetKind = classifyCursorModelPool(modelId);
    if (targetKind === "unknown") {
      return { kind: "unknown", remainingPct: null };
    }
    const matched = pools.filter((p) => p.kind === targetKind);
    if (!matched.length) {
      return { kind: "unknown", remainingPct: null };
    }
    const matchedVals = matched.flatMap((p) => (p.tightest !== null ? [p.tightest] : []));
    const tightest = matchedVals.length ? Math.min(...matchedVals) : null;
    if (tightest !== null && tightest <= 0) {
      if (onDemandAvailable && onDemandPool) {
        return onDemandPool.hasInfinity
          ? { kind: "unlimited", remainingPct: null }
          : { kind: "available", remainingPct: onDemandPool.tightest! };
      }
      return { kind: "exhausted", remainingPct: 0 };
    }
    if (matched.some((p) => p.hasInfinity)) return { kind: "unlimited", remainingPct: null };
    if (tightest !== null && tightest > 0) return { kind: "available", remainingPct: tightest };
    return { kind: "unknown", remainingPct: null };
  }

  // Account-level or merged single-pool evaluation: if ANY independent pool has capacity > 0, never mark exhausted.
  const anyFinitePoolServable = knownPools.filter((p) => p.tightest !== null && p.tightest > 0).map((p) => p.tightest!);
  const anyTrulyUnlimitedPool = knownPools.some((p) => p.hasInfinity && (p.tightest === null || p.tightest > 0));
  if (anyTrulyUnlimitedPool) return { kind: "unlimited", remainingPct: null };
  if (anyFinitePoolServable.length > 0) return { kind: "available", remainingPct: Math.max(...anyFinitePoolServable) };
  if (knownPools.every((p) => p.tightest !== null && p.tightest <= 0)) {
    return { kind: "exhausted", remainingPct: 0 };
  }
  return { kind: "unknown", remainingPct: null };
}

/**
 * Single authoritative account x model quota eligibility extractor shared by
 * catalog projection (`modelMetadata.ts`) and runtime routing (`proxyHandler.ts`).
 * Strictly distinguishes:
 *  - `0` (exhausted, never stripped into `undefined`)
 *  - `> 0` (available with finite remainingPct)
 *  - `unlimited` (explicit unlimited quota -> remainingPct: null, eligible)
 *  - `unknown` (missing/null quota -> remainingPct: null, eligible unless state says exhausted)
 */
export function resolveAccountModelQuota(input: {
  source: string;
  account?: AccountQuotaLike | null;
  sourceRemainingPct?: number | null;
  unlimited?: boolean;
  modelId?: string | null;
}): AccountModelQuotaStatus {
  const { source, account } = input;
  if (input.unlimited === true) return { kind: "unlimited", remainingPct: null };

  if (account) {
    const windows = modelWindows(source, account.windows);
    if (source.toLowerCase() === "cursor") {
      const cursorResolved = resolveCursorAccountQuota(windows, input.modelId);
      if (cursorResolved) return cursorResolved;
    }
    const hasInfinityWindow = windows.some((w) => w.remainingPct === Infinity);
    const winVals = windows.flatMap((w) => {
      const n = finitePct(w.remainingPct);
      return n !== null ? [n] : [];
    });
    if (winVals.length > 0) {
      const pct = Math.min(...winVals);
      return pct <= 0 ? { kind: "exhausted", remainingPct: 0 } : { kind: "available", remainingPct: pct };
    }
    if (hasInfinityWindow) return { kind: "unlimited", remainingPct: null };

    const summaryPct =
      finitePct(account.primaryRemainingPct) ??
      finitePct(account.servablePct) ??
      finitePct(account.bottleneckPct);
    if (summaryPct !== null) {
      return summaryPct <= 0 ? { kind: "exhausted", remainingPct: 0 } : { kind: "available", remainingPct: summaryPct };
    }
    const planText = `${account.plan ?? ""} ${account.planLabel ?? ""}`;
    if (/\bunlimited\b/i.test(planText)) return { kind: "unlimited", remainingPct: null };
    return { kind: "unknown", remainingPct: null };
  }

  if (input.sourceRemainingPct === Infinity) return { kind: "unlimited", remainingPct: null };
  const srcPct = finitePct(input.sourceRemainingPct);
  if (srcPct !== null) {
    return srcPct <= 0 ? { kind: "exhausted", remainingPct: 0 } : { kind: "available", remainingPct: srcPct };
  }
  return { kind: "unknown", remainingPct: null };
}

/**
 * Resolves effective quota across one or more scoped accounts for static fallback
 * offers using `resolveAccountModelQuota`, preserving 0% exhaustion accurately.
 */
export function resolveScopedSourceQuota(
  source: string,
  scopedAccounts: readonly AccountQuotaLike[],
  sourceRemainingPct?: number | null,
  modelId?: string | null,
): AccountModelQuotaStatus {
  if (scopedAccounts.length === 0) {
    return resolveAccountModelQuota({ source, account: null, sourceRemainingPct, modelId });
  }
  if (scopedAccounts.length === 1) {
    return resolveAccountModelQuota({ source, account: scopedAccounts[0], sourceRemainingPct, modelId });
  }
  const statuses = scopedAccounts.map((account) => resolveAccountModelQuota({ source, account, modelId }));
  if (statuses.some((s) => s.kind === "unlimited")) return { kind: "unlimited", remainingPct: null };
  const availPcts = statuses.flatMap((s) => (s.kind === "available" ? [s.remainingPct] : []));
  if (availPcts.length > 0) return { kind: "available", remainingPct: Math.max(...availPcts) };
  if (statuses.every((s) => s.kind === "exhausted")) return { kind: "exhausted", remainingPct: 0 };
  return { kind: "unknown", remainingPct: null };
}
