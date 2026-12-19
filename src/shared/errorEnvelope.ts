import { z } from "zod";
import { checkSecrets, redactDiagnosticText, redactImageData, redactSecrets, redactValue } from "./redaction";

const id = z.string().min(1);

export const ErrorCategory = z.enum([
  "model_missing",
  "overloaded",
  "quota_exhausted",
  "login_expired",
  "upstream_refusal",
  "timeout",
  "network",
  "process_exit",
  "local_error",
  "unknown",
  "unsupported_effort",
  "unsupported_image",
  "all_candidates_failed",
]);
export type ErrorCategory = z.infer<typeof ErrorCategory>;

export const ErrorAction = z.enum([
  "choose_model",
  "retry",
  "switch_account",
  "reauthenticate",
  "revise_request",
  "restart_agent",
  "inspect",
  "choose_effort",
  "remove_image",
]);
export type ErrorAction = z.infer<typeof ErrorAction>;

export const StructuredConflictCode = z.enum(["MIGRATION_PENDING", "REVISION_CONFLICT"]);
export type StructuredConflictCode = z.infer<typeof StructuredConflictCode>;

export const CONFLICT_ERROR_CODES = {
  MIGRATION_PENDING: "MIGRATION_PENDING",
  REVISION_CONFLICT: "REVISION_CONFLICT",
} as const satisfies Record<StructuredConflictCode, StructuredConflictCode>;

export const StructuredConflictErrorResponse = z.object({
  error: z.string(),
  code: StructuredConflictCode,
  status: z.literal(409).optional(),
  hint: z.string().optional(),
});
export type StructuredConflictErrorResponse = z.infer<typeof StructuredConflictErrorResponse>;

export const ErrorSource = z.enum(["upstream", "gateway", "kernel", "local", "desktop_proxy"]);
export type ErrorSource = z.infer<typeof ErrorSource>;

export const ErrorCause = z.strictObject({
  category: ErrorCategory,
  source: ErrorSource,
  redactedText: z.string(),
  action: ErrorAction,
  code: z.union([z.string(), z.number()]).optional(),
  conflictCode: StructuredConflictCode.optional(),
  status: z.int().min(100).max(599).optional(),
  retryAfterMs: z.int().nonnegative().optional(),
  retryable: z.boolean().optional(),
});
export type ErrorCause = z.infer<typeof ErrorCause>;

export const ErrorAttempt = z.strictObject({
  source: id,
  accountKey: id,
  attemptedSlot: id.optional(),
  cause: ErrorCause,
});
export type ErrorAttempt = z.infer<typeof ErrorAttempt>;

export const ErrorEnvelope = ErrorCause.extend({
  callId: id,
  turnId: id.optional(),
  parentCallId: id.optional(),
  parentTurnId: id.optional(),
  attempts: z.array(ErrorAttempt).optional(),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;

const MAX_REDACTED_ERROR_CHARS = 8192;
const MAX_ATTEMPTS = 32;
const UUID_WITH_OPTIONAL_PREFIX_RE = /^(?:[A-Za-z0-9_-]{1,24}-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FORBIDDEN_TOKEN_FRAGMENT_RE =
  /(?:^sk-|^gh[pousr]_|^github_pat_|^sntr[ysu]_|^xox[baprs]-|^AKIA[0-9A-Z]{8,}|^eyJ[A-Za-z0-9_-]{6,}|^syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_|^(?:cog|new1)_[A-Za-z0-9]{12,})/i;

export function generateSafeCorrelationId(prefix = "call"): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

/**
 * Verify whether an identifier (callId, turnId, source, accountKey) is safe to expose on public boundaries.
 */
export function isPublicSafeIdentifier(
  value: string,
  opts?: { maxLen?: number; allowMaskedEmail?: boolean; extraMask?: (s: string) => string },
): boolean {
  const maxLen = opts?.maxLen ?? 128;
  if (!value || value.length > maxLen || value !== value.trim()) return false;
  const pattern = opts?.allowMaskedEmail ? /^[A-Za-z0-9._*@+:# ·-]+$/ : /^[A-Za-z0-9._:-]+$/;
  if (!pattern.test(value)) return false;
  if (opts?.extraMask && opts.extraMask(value) !== value) return false;
  if (!checkSecrets(value).ok || redactSecrets(value) !== value || redactImageData(value) !== value) return false;
  if (FORBIDDEN_TOKEN_FRAGMENT_RE.test(value)) return false;
  if (!UUID_WITH_OPTIONAL_PREFIX_RE.test(value)) {
    const compact = value.replace(/[._*@+:# ·-]/g, "");
    if (/[A-Za-z0-9]{28,}/.test(compact)) return false;
  }
  return true;
}

export function sanitizeCorrelationId(
  raw: unknown,
  fallback?: string,
  extraMask?: (s: string) => string,
): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (isPublicSafeIdentifier(trimmed, { maxLen: 128, extraMask })) return trimmed;
  }
  if (fallback && isPublicSafeIdentifier(fallback, { maxLen: 128, extraMask })) return fallback;
  return generateSafeCorrelationId("call");
}

export function sanitizeOptionalCorrelationId(
  raw: unknown,
  extraMask?: (s: string) => string,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return isPublicSafeIdentifier(trimmed, { maxLen: 128, extraMask }) ? trimmed : generateSafeCorrelationId("turn");
}

export function sanitizePublicErrorCode(
  raw: unknown,
  extraMask?: (s: string) => string,
): string | number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Math.abs(raw) <= 1_000_000 ? Math.trunc(raw) : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (extraMask && extraMask(trimmed) !== trimmed) return "redacted_code";
  if (
    trimmed.length > 64 ||
    !/^[A-Za-z0-9_.-]+$/.test(trimmed) ||
    !checkSecrets(trimmed).ok ||
    redactImageData(trimmed) !== trimmed ||
    FORBIDDEN_TOKEN_FRAGMENT_RE.test(trimmed) ||
    /[A-Za-z0-9]{28,}/.test(trimmed.replace(/[_.-]/g, ""))
  ) {
    return "redacted_code";
  }
  return trimmed;
}

export function sanitizeAttemptIdentifier(
  raw: unknown,
  fallback: string,
  allowMaskedEmail: boolean,
  extraMask?: (s: string) => string,
): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return isPublicSafeIdentifier(trimmed, { maxLen: 64, allowMaskedEmail, extraMask }) ? trimmed : fallback;
}

/**
 * Redact secrets and raw base64 image payloads while preserving newlines and trailing trace markers.
 */
export function sanitizeErrorText(raw: unknown, extraMask?: (s: string) => string): string {
  if (typeof raw !== "string" || !raw) return "";
  const cleaned = redactDiagnosticText(redactImageData(raw), extraMask ? { extraMask } : undefined);
  if (cleaned.length <= MAX_REDACTED_ERROR_CHARS) return cleaned;
  const head = cleaned.slice(0, MAX_REDACTED_ERROR_CHARS - 512);
  const tail = cleaned.slice(-480);
  return `${head}\n...[truncated]...\n${tail}`;
}

/**
 * Redact RPC parameters (including `{ type: "image", data }` and `contentBase64`) before diagnostics or logging.
 */
export function sanitizeRpcParams<T>(input: T): T {
  const seen = new WeakSet<object>();
  function walk(value: unknown): unknown {
    if (typeof value === "string") return sanitizeErrorText(value);
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.slice(0, 200).map(walk);
      const obj = value as Record<string, unknown>;
      const isImageObj = obj.type === "image" && typeof obj.data === "string";
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if ((isImageObj && k === "data") || k === "contentBase64") {
          out[k] = "[image omitted]";
        } else {
          out[k] = walk(v);
        }
      }
      return redactValue(out);
    } finally {
      seen.delete(value);
    }
  }
  return walk(input) as T;
}

const QUOTA_CODES = new Set([
  "insufficient_quota",
  "quota_exhausted",
  "quota_exceeded",
  "usage_limit_reached",
  "billing_hard_limit_reached",
  "credit_balance_too_low",
  "plan_limit_reached",
  "monthly_limit_reached",
  "daily_limit_reached",
]);

const OVERLOAD_CODES = new Set([
  "rate_limit",
  "rate_limit_exceeded",
  "overloaded",
  "overloaded_error",
  "server_busy",
  "too_many_requests",
  "capacity_exceeded",
]);

const AUTH_CODES = new Set([
  "invalid_token",
  "unauthorized",
  "unauthenticated",
  "authentication_error",
  "token_expired",
  "invalid_api_key",
  "auth_expired",
  "login_expired",
]);

const MODEL_MISSING_CODES = new Set([
  "model_not_found",
  "unknown_model",
  "model_not_supported",
  "invalid_model",
]);

const REFUSAL_CODES = new Set([
  "content_policy",
  "content_policy_violation",
  "content_filter",
  "safety_refusal",
  "policy_violation",
  "moderation_blocked",
  "prompt_blocked",
]);

const EFFORT_CODES = new Set([
  "invalid_effort",
  "unsupported_effort",
  "invalid_reasoning_effort",
  "unsupported_reasoning_effort",
]);

const IMAGE_CODES = new Set([
  "unsupported_modality",
  "unsupported_image",
  "image_not_supported",
  "vision_not_supported",
]);

const LOCAL_IO_CODES = new Set([
  "spawn",
  "load_error",
  "enoent",
  "eacces",
  "eperm",
  "eio",
  "enospc",
  "erofs",
  "eisdir",
  "enotdir",
  "emfile",
  "epipe",
  "econnrefused",
  "einval",
  "ebadf",
  "enomem",
]);

const TIMEOUT_CODES = new Set([
  "timeout",
  "etimedout",
  "abort_err",
  "gateway_timeout",
  "timeouterror",
  "und_err_connect_timeout",
  "und_err_headers_timeout",
  "und_err_body_timeout",
]);

const PROXY_NETWORK_CODES = new Set([
  "kernel_unreachable",
  "upstream_unreachable",
  "gateway_unreachable",
  "bad_gateway",
  "ehostunreach",
  "enetunreach",
  "econnreset",
  "enotfound",
  "eai_again",
]);

function defaultActionForCategory(category: ErrorCategory): ErrorAction {
  switch (category) {
    case "model_missing":
      return "choose_model";
    case "overloaded":
    case "timeout":
    case "network":
      return "retry";
    case "quota_exhausted":
      return "switch_account";
    case "login_expired":
      return "reauthenticate";
    case "upstream_refusal":
      return "revise_request";
    case "process_exit":
      return "restart_agent";
    case "unsupported_effort":
      return "choose_effort";
    case "unsupported_image":
      return "remove_image";
    default:
      return "inspect";
  }
}

const GENERIC_RPC_CODES = new Set<string | number>(["unknown", "redacted_code", -32603, -32602, -32600, -32000, 429, "429", "gateway_upstream_error"]);

const EXPLICIT_QUOTA_TEXT_RE =
  /\binsufficient_quota\b|\bquota[ _-]+(?:exhausted|exceeded)\b|\busage[ _-]+limit(?:[ _-]+reached)?\b|\bcredit(?:s|[ _-]+balance)?[ _-]+(?:exhausted|too[ _-]+low)\b|\b(?:hit|reached|exceeded)\s+(?:your\s+|the\s+)?(?:5-?h(?:our)?|five[- ]hour|weekly|daily|monthly|usage|plan)\s+limit\b|\b(?:5-?h(?:our)?|five[- ]hour|weekly)\s+(?:usage\s+)?limit\b|\b(?:upgrade\s+to\s+(?:pro|plus|max|ultra)|purchase\s+more\s+credits|(?:use\s+(?:a\s+)?)?reset\s+credit)\b|\btry\s+again\s+at\s+(?:[a-z]{3,9}\s+\d|\d{1,2}[:/]\d{2}|\d{4}-\d{2}-\d{2})|\b(?:try\s+again|resets?)\s+in\s+\d+\s*(?:h(?:ours?|rs?)?|d(?:ays?)?|w(?:eeks?)?)\b|\bexhausted\s+your\s+capacity\b|\bcapacity\s+exhausted\b|\bdaily[ _-]+limit\b|\bquota\s+(?:will\s+)?reset\b|5\s*小时(?:用量|使用|配额|限额)|周(?:用量|配额|限额)|额度(?:已)?(?:用尽|耗尽)|配额(?:已)?(?:用尽|耗尽)/i;

function hasTransientShortRetryAfter(rawText: string, retryAfterMs?: number): boolean {
  if (retryAfterMs !== undefined && retryAfterMs <= 5_000) return true;
  const patterns = [
    /\bretry[-_ ]?after\s*(?:=|:|\s)\s*(\d+(?:\.\d+)?)\s*(ms|s|sec(?:ond)?s?)?(?=\b|[^a-z0-9])/gi,
    /\btry\s+again\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec(?:ond)?s?)\b/gi,
  ];
  for (const re of patterns) {
    for (const match of rawText.matchAll(re)) {
      const value = Number(match[1]);
      const unit = (match[2] ?? "s").toLowerCase();
      if (!Number.isFinite(value)) continue;
      if (unit === "ms" ? value <= 5_000 : value <= 5) return true;
    }
  }
  return false;
}

export interface ClassifyErrorInput {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  retryAfterMs?: unknown;
  source?: ErrorSource;
  hasUpstreamResponse?: boolean;
  stage?: "preflight" | "handshake" | "prompt" | "gateway_preflight" | "gateway_upstream";
  method?: string;
  configId?: string;
  extraMask?: (s: string) => string;
}

function validStatus(status: unknown): number | undefined {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

function validRetryAfterMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(86_400_000 * 7, Math.round(value));
}

export function isConsistentSourceCategory(category: ErrorCategory, source: ErrorSource): boolean {
  if (category === "upstream_refusal" && source !== "upstream") return false;
  if (category === "process_exit" && source !== "local") return false;
  if (category === "local_error" && source !== "local") return false;
  if (category === "all_candidates_failed" && source !== "gateway") return false;
  return true;
}

/**
 * Single source of truth for C2 classification AND 429 quota_exhausted vs overloaded disambiguation.
 * Never classifies unknown error codes using broad "model" or "拒绝" substring heuristics,
 * and never attributes local/gateway failures without upstream response to `upstream_refusal`.
 */
export function classifyErrorCause(input: ClassifyErrorInput): ErrorCause {
  const rawCodeStr = typeof input.code === "string" ? input.code.trim().toLowerCase() : undefined;
  const safeCode = sanitizePublicErrorCode(input.code, input.extraMask);
  const normCode = rawCodeStr && rawCodeStr.length <= 64 ? rawCodeStr : undefined;
  const status = validStatus(input.status);
  const retryAfterMs = validRetryAfterMs(input.retryAfterMs);
  const rawText = typeof input.message === "string" ? input.message : String(input.message ?? "");
  const redactedText = sanitizeErrorText(rawText, input.extraMask);
  const hasGenericOrNoCode = safeCode === undefined || GENERIC_RPC_CODES.has(safeCode);

  const finish = (category: ErrorCategory, source: ErrorSource, action: ErrorAction): ErrorCause => ({
    category,
    source,
    redactedText,
    action,
    ...(safeCode !== undefined ? { code: safeCode } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });

  // 1. Gateway candidate exhaustion vs zero-candidate preflight
  if (normCode === "exhausted" || normCode === "all_candidates_failed") {
    return finish("all_candidates_failed", "gateway", "inspect");
  }
  if (normCode === "no_candidates") {
    return finish("unknown", "gateway", "switch_account");
  }

  // 2. Kernel / Gateway / Desktop Proxy / Local timeout (preserve explicit source)
  if (normCode && TIMEOUT_CODES.has(normCode)) {
    const src: ErrorSource = input.source ?? (normCode === "gateway_timeout" ? "gateway" : "kernel");
    return finish("timeout", src, "retry");
  }

  // 2b. Desktop proxy transport failures (504 timeout / 502 unreachable)
  if (input.source === "desktop_proxy") {
    if (status === 504) {
      return finish("timeout", "desktop_proxy", "retry");
    }
    if (
      status === 502 ||
      (normCode !== undefined && (PROXY_NETWORK_CODES.has(normCode) || LOCAL_IO_CODES.has(normCode)))
    ) {
      return finish("network", "desktop_proxy", "retry");
    }
  }

  // 2c. Proxy / network reachability codes (non-local)
  if (normCode && PROXY_NETWORK_CODES.has(normCode) && input.source !== "local") {
    const src: ErrorSource =
      input.source ??
      (normCode === "gateway_unreachable" || normCode === "bad_gateway"
        ? "gateway"
        : normCode === "upstream_unreachable"
          ? "upstream"
          : "desktop_proxy");
    return finish("network", src, "retry");
  }

  // 3. Subprocess exit (always local)
  if (normCode === "process-exit" || normCode === "process_exit") {
    return finish("process_exit", "local", "restart_agent");
  }

  // 4. Local OS / IO / spawn codes (always local_error)
  if (normCode && LOCAL_IO_CODES.has(normCode)) {
    return finish("local_error", "local", "inspect");
  }

  // 5. Structured semantic codes (preserved even when caught at local/gateway preflight!)
  if (normCode && MODEL_MISSING_CODES.has(normCode)) {
    return finish("model_missing", input.source ?? "upstream", "choose_model");
  }
  if (normCode && EFFORT_CODES.has(normCode)) {
    return finish("unsupported_effort", input.source ?? "upstream", "choose_effort");
  }
  if (normCode && IMAGE_CODES.has(normCode)) {
    return finish("unsupported_image", input.source ?? "upstream", "remove_image");
  }

  // 5b. Generic local / preflight failure without structured model/effort/image code
  if (
    input.source === "local" ||
    (input.stage === "preflight" && input.source !== "gateway" && !input.hasUpstreamResponse)
  ) {
    return finish("local_error", "local", "inspect");
  }

  if (normCode && QUOTA_CODES.has(normCode)) {
    return finish("quota_exhausted", input.source ?? "upstream", "switch_account");
  }
  if (normCode && AUTH_CODES.has(normCode)) {
    return finish("login_expired", input.source ?? "upstream", "reauthenticate");
  }
  if (normCode && REFUSAL_CODES.has(normCode)) {
    const confirmedUpstream =
      input.source === "upstream" ||
      (input.source === undefined && (input.hasUpstreamResponse === true || (status !== undefined && status >= 400)));
    if (confirmedUpstream) {
      return finish("upstream_refusal", "upstream", "revise_request");
    }
    const nonUpSource: ErrorSource = input.source ?? "local";
    return finish(nonUpSource === "local" ? "local_error" : "unknown", nonUpSource, "inspect");
  }

  const inferredOnlineSource: ErrorSource =
    input.source ??
    (input.hasUpstreamResponse || status !== undefined || safeCode !== undefined ? "upstream" : "local");

  // 6. Explicit quota exhaustion (Codex 5h/weekly & AGY RESOURCE_EXHAUSTED) vs temporary 429/529 overload (before -32000 auth fallback)
  const hasResourceExhausted = normCode === "resource_exhausted" || /\bRESOURCE_EXHAUSTED\b/i.test(rawText);
  const agyQuotaSemantics =
    /\b(?:quota|exhausted\s+your\s+capacity|capacity\s+exhausted|daily[ _-]+limit|rateLimitExceeded|rate_limit_exceeded|reset)\b/i.test(
      rawText,
    ) || normCode === "ratelimitexceeded";
  const explicitQuotaText = EXPLICIT_QUOTA_TEXT_RE.test(rawText) || (hasResourceExhausted && agyQuotaSemantics);
  const shortTransient = hasTransientShortRetryAfter(rawText, retryAfterMs);
  const overloadOrAmbiguousCode =
    hasGenericOrNoCode ||
    (normCode !== undefined &&
      (OVERLOAD_CODES.has(normCode) || normCode === "resource_exhausted" || normCode === "ratelimitexceeded"));
  if (overloadOrAmbiguousCode && explicitQuotaText && !shortTransient && inferredOnlineSource !== "local") {
    return finish("quota_exhausted", inferredOnlineSource, "switch_account");
  }
  if (normCode && OVERLOAD_CODES.has(normCode)) {
    return finish("overloaded", input.source ?? "upstream", "retry");
  }
  if (
    status === 429 ||
    status === 529 ||
    (overloadOrAmbiguousCode &&
      inferredOnlineSource !== "local" &&
      (normCode === "resource_exhausted" ||
        normCode === "ratelimitexceeded" ||
        /\b(?:rate[ _-]?limit(?:[ _-]?exceeded)?|server busy|temporarily overloaded|too many requests|RESOURCE_EXHAUSTED)\b/i.test(
          rawText,
        )))
  ) {
    return finish("overloaded", inferredOnlineSource, "retry");
  }

  // 7. Authentication failure (HTTP 401 or -32000 without conflicting non-auth HTTP status)
  if (
    status === 401 ||
    (safeCode === -32000 && (status === undefined || status === 401 || status === 403)) ||
    (hasGenericOrNoCode &&
      /\b(?:unauthenticated|unauthorized|not logged in|login required|login expired|token expired|authentication required)\b|尚未登录|登录已失效/i.test(
        rawText,
      ))
  ) {
    return finish("login_expired", inferredOnlineSource === "local" ? "upstream" : inferredOnlineSource, "reauthenticate");
  }

  // 8. Explicit effort / image / model-not-found only when code is generic/absent
  if (
    hasGenericOrNoCode &&
    ((input.method === "session/set_config_option" && /effort|thought/i.test(input.configId ?? "")) ||
      /\bunsupported (?:reasoning[ _-]?)?effort\b|\bunsupported format of modelId\b|拒绝思考档位/i.test(rawText))
  ) {
    return finish("unsupported_effort", inferredOnlineSource === "local" ? "upstream" : inferredOnlineSource, "choose_effort");
  }
  if (
    hasGenericOrNoCode &&
    inferredOnlineSource !== "local" &&
    /\b(?:unsupported[ _-]?(?:image|modality|vision)|images? (?:not supported|unavailable)|does not support (?:images?|vision|modalit(?:y|ies)))\b/i.test(
      rawText,
    )
  ) {
    return finish("unsupported_image", inferredOnlineSource, "remove_image");
  }
  if (
    hasGenericOrNoCode &&
    status === 404 &&
    /\bmodel\b[\s\S]{0,80}\b(?:not found|does not exist)\b/i.test(rawText)
  ) {
    return finish("model_missing", inferredOnlineSource, "choose_model");
  }

  // 9. Unclassified: if no upstream response/status/code and source was local, keep local_error; otherwise unknown
  if (inferredOnlineSource === "local") {
    return finish("local_error", "local", "inspect");
  }
  return finish("unknown", inferredOnlineSource, "inspect");
}

export function isQuotaExhaustedCause(
  input: string | (ClassifyErrorInput & { errorEnvelope?: { category?: ErrorCategory; source?: ErrorSource } | null }),
): boolean {
  if (typeof input === "string") {
    return classifyErrorCause({ message: input, hasUpstreamResponse: true }).category === "quota_exhausted";
  }
  if (input.errorEnvelope?.category) {
    const src = input.errorEnvelope.source ?? "upstream";
    if (isConsistentSourceCategory(input.errorEnvelope.category, src)) {
      return input.errorEnvelope.category === "quota_exhausted";
    }
  }
  return classifyErrorCause({ ...input, hasUpstreamResponse: input.hasUpstreamResponse ?? true }).category === "quota_exhausted";
}

function sanitizeUnknownCause(rawCause: unknown, fallbackInput: ClassifyErrorInput): ErrorCause {
  if (rawCause && typeof rawCause === "object") {
    const c = rawCause as Record<string, unknown>;
    const catParsed = ErrorCategory.safeParse(c.category);
    const srcParsed = ErrorSource.safeParse(c.source);
    const actParsed = ErrorAction.safeParse(c.action);
    if (
      catParsed.success &&
      srcParsed.success &&
      (actParsed.success || c.action === undefined) &&
      isConsistentSourceCategory(catParsed.data, srcParsed.data)
    ) {
      const safeCode = sanitizePublicErrorCode(c.code, fallbackInput.extraMask);
      const status = validStatus(c.status) ?? validStatus(fallbackInput.status);
      const retryAfterMs = validRetryAfterMs(c.retryAfterMs);
      const redactedText = sanitizeErrorText(
        typeof c.redactedText === "string" ? c.redactedText : fallbackInput.message,
        fallbackInput.extraMask,
      );
      const action = actParsed.success ? actParsed.data : defaultActionForCategory(catParsed.data);
      return {
        category: catParsed.data,
        source: srcParsed.data,
        action,
        redactedText,
        ...(safeCode !== undefined ? { code: safeCode } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(typeof c.retryable === "boolean" ? { retryable: c.retryable } : {}),
      };
    }
    return classifyErrorCause({
      code: c.code ?? fallbackInput.code,
      message: typeof c.redactedText === "string" ? c.redactedText : (c.message ?? fallbackInput.message),
      status: c.status ?? fallbackInput.status,
      retryAfterMs: c.retryAfterMs ?? fallbackInput.retryAfterMs,
      source: srcParsed.success ? srcParsed.data : fallbackInput.source,
      hasUpstreamResponse: fallbackInput.hasUpstreamResponse,
      extraMask: fallbackInput.extraMask,
    });
  }
  return classifyErrorCause(fallbackInput);
}

export function normalizeUnknownAttempts(
  rawAttempts: unknown,
  extraMask?: (s: string) => string,
): ErrorAttempt[] | undefined {
  if (!Array.isArray(rawAttempts) || rawAttempts.length === 0) return undefined;
  const out: ErrorAttempt[] = [];
  for (const item of rawAttempts.slice(0, MAX_ATTEMPTS)) {
    if (!item || typeof item !== "object") {
      out.push({
        source: "gateway",
        accountKey: "unknown",
        cause: classifyErrorCause({
          message: typeof item === "string" ? item : "invalid attempt entry",
          source: "gateway",
          extraMask,
        }),
      });
      continue;
    }
    const obj = item as Record<string, unknown>;
    const source = sanitizeAttemptIdentifier(obj.source, "gateway", false, extraMask);
    const accountKey = sanitizeAttemptIdentifier(obj.accountKey, "unknown", true, extraMask);
    const cause = sanitizeUnknownCause(obj.cause, {
      code: obj.code,
      message: obj.message ?? "attempt failed",
      status: obj.status,
      retryAfterMs: obj.retryAfterMs,
      source: "upstream",
      hasUpstreamResponse: obj.status !== undefined || obj.code !== undefined,
      extraMask,
    });
    out.push({ source, accountKey, cause });
  }
  return out.length > 0 ? out : undefined;
}

export interface BuildErrorEnvelopeOptions extends ClassifyErrorInput {
  callId?: unknown;
  turnId?: unknown;
  parentCallId?: unknown;
  parentTurnId?: unknown;
  existingEnvelope?: unknown;
  attempts?: unknown;
}

/**
 * Validate, bound, and scrub an unknown candidate ErrorEnvelope for public output (Gateway JSON, Transcript JSONL, WS, DOM).
 * Never throws on malformed adapter input; replaces unsafe correlation IDs or secret-tainted codes.
 */
export function sanitizePublicErrorEnvelope(
  raw: unknown,
  opts?: {
    fallbackCallId?: string;
    turnId?: unknown;
    parentCallId?: unknown;
    parentTurnId?: unknown;
    statusHint?: number;
    extraMask?: (s: string) => string;
  },
): ErrorEnvelope | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const extraMask = opts?.extraMask;
  const callId = sanitizeCorrelationId(obj.callId, opts?.fallbackCallId, extraMask);
  const turnId =
    sanitizeOptionalCorrelationId(obj.turnId, extraMask) ??
    sanitizeOptionalCorrelationId(opts?.turnId, extraMask);
  const parentCallId =
    sanitizeOptionalCorrelationId(obj.parentCallId, extraMask) ??
    sanitizeOptionalCorrelationId(opts?.parentCallId, extraMask);
  const parentTurnId =
    sanitizeOptionalCorrelationId(obj.parentTurnId, extraMask) ??
    sanitizeOptionalCorrelationId(opts?.parentTurnId, extraMask);
  const srcParsed = ErrorSource.safeParse(obj.source);
  const cause = sanitizeUnknownCause(obj, {
    code: obj.code,
    message: typeof obj.redactedText === "string" ? obj.redactedText : obj.message,
    status: obj.status ?? opts?.statusHint,
    retryAfterMs: obj.retryAfterMs,
    source: srcParsed.success ? srcParsed.data : undefined,
    hasUpstreamResponse: srcParsed.data === "upstream" || obj.status !== undefined,
    extraMask,
  });
  const attempts = normalizeUnknownAttempts(obj.attempts, extraMask);
  return {
    ...cause,
    callId,
    ...(turnId ? { turnId } : {}),
    ...(parentCallId ? { parentCallId } : {}),
    ...(parentTurnId ? { parentTurnId } : {}),
    ...(attempts ? { attempts } : {}),
  };
}

function hasMinimumEnvelopeShape(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    ErrorCategory.safeParse(obj.category).success &&
    ErrorSource.safeParse(obj.source).success &&
    ErrorAction.safeParse(obj.action).success &&
    typeof obj.redactedText === "string" &&
    obj.redactedText.trim().length > 0
  );
}

export function buildErrorEnvelope(opts: BuildErrorEnvelopeOptions): ErrorEnvelope {
  const extraMask = opts.extraMask;
  const fallbackCallId = typeof opts.callId === "string" ? opts.callId : undefined;
  if (hasMinimumEnvelopeShape(opts.existingEnvelope)) {
    const sanitized = sanitizePublicErrorEnvelope(opts.existingEnvelope, {
      fallbackCallId,
      turnId: opts.turnId,
      parentCallId: opts.parentCallId,
      parentTurnId: opts.parentTurnId,
      statusHint: validStatus(opts.status),
      extraMask,
    });
    if (sanitized) return sanitized;
  }

  const callId = sanitizeCorrelationId(opts.callId, undefined, extraMask);
  const turnId = sanitizeOptionalCorrelationId(opts.turnId, extraMask);
  const parentCallId = sanitizeOptionalCorrelationId(opts.parentCallId, extraMask);
  const parentTurnId = sanitizeOptionalCorrelationId(opts.parentTurnId, extraMask);
  const normalizedAttempts = normalizeUnknownAttempts(opts.attempts, extraMask);
  const cause = classifyErrorCause(opts);
  return {
    ...cause,
    callId,
    ...(turnId ? { turnId } : {}),
    ...(parentCallId ? { parentCallId } : {}),
    ...(parentTurnId ? { parentTurnId } : {}),
    ...(normalizedAttempts ? { attempts: normalizedAttempts } : {}),
  };
}

export const ERROR_CATEGORY_LABELS: Readonly<Record<ErrorCategory, string>> = {
  model_missing: "模型不存在或不可用",
  overloaded: "服务暂时过载",
  quota_exhausted: "账号额度已耗尽",
  login_expired: "登录凭证已失效",
  upstream_refusal: "上游策略拒绝请求",
  timeout: "等待响应超时",
  network: "网络连接失败",
  process_exit: "本地智能体进程退出",
  local_error: "本地执行错误",
  unknown: "未知原因（原样保留）",
  unsupported_effort: "不支持所选思考档位",
  unsupported_image: "不支持图片输入",
  all_candidates_failed: "全部候选账号调用失败",
};

export const ERROR_SOURCE_LABELS: Readonly<Record<ErrorSource, string>> = {
  upstream: "上游模型服务",
  gateway: "本地账号网关",
  kernel: "本地内核",
  local: "本机进程 / 环境",
  desktop_proxy: "桌面端代理",
};

export interface DesktopProxyErrorEnvelopeInput {
  code?: string | number;
  message: string;
  status: number;
  category?: "timeout" | "network";
  retryable?: boolean;
  callId?: string;
  extraMask?: (s: string) => string;
}

/**
 * Builds a strict, L0-compliant ErrorEnvelope for Electron desktop IPC proxy transport errors (F-076).
 */
export function createDesktopProxyErrorEnvelope(input: DesktopProxyErrorEnvelopeInput): ErrorEnvelope {
  const status = validStatus(input.status) ?? (input.category === "timeout" ? 504 : 502);
  const category: ErrorCategory = input.category ?? (status === 504 ? "timeout" : "network");
  const safeCode = sanitizePublicErrorCode(
    input.code ?? (category === "timeout" ? "gateway_timeout" : "kernel_unreachable"),
    input.extraMask,
  );
  const redactedText = sanitizeErrorText(input.message, input.extraMask);
  return {
    category,
    source: "desktop_proxy",
    action: "retry",
    redactedText,
    callId: sanitizeCorrelationId(input.callId, undefined, input.extraMask),
    ...(safeCode !== undefined ? { code: safeCode } : {}),
    status,
    retryable: input.retryable ?? true,
  };
}

export const ERROR_ACTION_LABELS: Readonly<Record<ErrorAction, string>> = {
  choose_model: "刷新能力列表后重新选择可用模型",
  retry: "稍后重试当前请求",
  switch_account: "切换同源可用账号或等待额度重置后继续",
  reauthenticate: "前往对应入口或账号管理重新登录授权",
  revise_request: "调整提示词或输入内容后重新发送",
  restart_agent: "点击重试以重新拉起本地智能体进程",
  inspect: "请展开诊断详情或重试，若持续出现可复制诊断信息排查",
  choose_effort: "更换思考强度档位后重试",
  remove_image: "移除图片附件或改用支持视觉的模型",
};

/**
 * Build a unified public redacted diagnostic string for clipboard copy across both historical and active error cards.
 */
export function formatPublicErrorDiagnostic(message: string, envelope?: unknown): string {
  const safeEnv = sanitizePublicErrorEnvelope(envelope);
  if (!safeEnv) {
    return sanitizeErrorText(message) || "请求失败";
  }
  const lines: string[] = [
    `category: ${safeEnv.category} (${ERROR_CATEGORY_LABELS[safeEnv.category] ?? safeEnv.category})`,
    `source: ${safeEnv.source} (${ERROR_SOURCE_LABELS[safeEnv.source] ?? safeEnv.source})`,
    `action: ${safeEnv.action} (${ERROR_ACTION_LABELS[safeEnv.action] ?? safeEnv.action})`,
  ];
  if (safeEnv.code !== undefined) lines.push(`code: ${String(safeEnv.code)}`);
  if (safeEnv.status !== undefined) lines.push(`status: ${safeEnv.status}`);
  if (safeEnv.retryAfterMs !== undefined) lines.push(`retryAfterMs: ${safeEnv.retryAfterMs}`);
  lines.push(`callId: ${safeEnv.callId}`);
  if (safeEnv.turnId) lines.push(`turnId: ${safeEnv.turnId}`);
  if (safeEnv.parentCallId) lines.push(`parentCallId: ${safeEnv.parentCallId}`);
  if (safeEnv.parentTurnId) lines.push(`parentTurnId: ${safeEnv.parentTurnId}`);
  if (safeEnv.attempts?.length) {
    lines.push(`attempts (${safeEnv.attempts.length}):`);
    for (const [idx, att] of safeEnv.attempts.entries()) {
      const codePart = att.cause.code !== undefined ? ` (${String(att.cause.code)})` : "";
      const bodyPart = att.cause.redactedText ? ` - ${att.cause.redactedText}` : "";
      lines.push(`  ${idx + 1}. ${att.source}/${att.accountKey}: ${att.cause.category}${codePart}${bodyPart}`);
    }
  }
  lines.push("---");
  lines.push(safeEnv.redactedText || sanitizeErrorText(message));
  return lines.join("\n");
}

export const STRUCTURED_ERROR_CODES = {
  // 400
  INVALID_REQUEST: "INVALID_REQUEST",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  BAD_SETTINGS_PATCH: "BAD_SETTINGS_PATCH",
  UNSUPPORTED_OPERATION: "UNSUPPORTED_OPERATION",
  // 401
  AUTH_EXPIRED: "AUTH_EXPIRED",
  UNAUTHORIZED: "UNAUTHORIZED",
  INVALID_TOKEN: "INVALID_TOKEN",
  LOGIN_REQUIRED: "LOGIN_REQUIRED",
  // 403
  REDLINE_BLOCKED: "REDLINE_BLOCKED",
  READONLY_MACHINE: "READONLY_MACHINE",
  FORBIDDEN: "FORBIDDEN",
  // 404
  NOT_FOUND: "NOT_FOUND",
  THREAD_NOT_FOUND: "THREAD_NOT_FOUND",
  ACCOUNT_NOT_FOUND: "ACCOUNT_NOT_FOUND",
  SNAPSHOT_NOT_FOUND: "SNAPSHOT_NOT_FOUND",
  MODEL_NOT_FOUND: "MODEL_NOT_FOUND",
  TICKET_NOT_FOUND: "TICKET_NOT_FOUND",
  // 409
  MIGRATION_PENDING: "MIGRATION_PENDING",
  REVISION_CONFLICT: "REVISION_CONFLICT",
  CONFLICT: "CONFLICT",
  LOCK_BUSY: "LOCK_BUSY",
  STALE_BASELINE: "STALE_BASELINE",
  GAVEL_TICKET_INVALID: "GAVEL_TICKET_INVALID",
  // 410
  GONE: "GONE",
  ROUTE_RETIRED: "ROUTE_RETIRED",
  // 428
  GAVEL_REQUIRED: "GAVEL_REQUIRED",
  // 500
  SETTINGS_CORRUPT_JSON: "SETTINGS_CORRUPT_JSON",
  SETTINGS_READ_ERROR: "SETTINGS_READ_ERROR",
  SETTINGS_INVALID_ROOT: "SETTINGS_INVALID_ROOT",
  SETTINGS_INVALID_READONLY_MODE: "SETTINGS_INVALID_READONLY_MODE",
  STORAGE_CORRUPT_JSON: "STORAGE_CORRUPT_JSON",
  STORAGE_READ_ERROR: "STORAGE_READ_ERROR",
  // 502
  UPSTREAM_ERROR: "UPSTREAM_ERROR",
  BAD_GATEWAY: "BAD_GATEWAY",
  GATEWAY_UNREACHABLE: "GATEWAY_UNREACHABLE",
  KERNEL_UNREACHABLE: "KERNEL_UNREACHABLE",
  UPSTREAM_UNREACHABLE: "UPSTREAM_UNREACHABLE",
  // 503
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  MODULE_DEGRADED: "MODULE_DEGRADED",
  // 504
  TIMEOUT: "TIMEOUT",
  GATEWAY_TIMEOUT: "GATEWAY_TIMEOUT",
} as const;

export type StructuredErrorCode = (typeof STRUCTURED_ERROR_CODES)[keyof typeof STRUCTURED_ERROR_CODES];

export const ERROR_CODE_TO_HTTP_STATUS: Readonly<Record<string, number>> = Object.freeze({
  INVALID_REQUEST: 400,
  VALIDATION_FAILED: 400,
  BAD_SETTINGS_PATCH: 400,
  UNSUPPORTED_OPERATION: 400,
  INVALID_ARGUMENT: 400,
  AUTH_EXPIRED: 401,
  auth_expired: 401,
  UNAUTHORIZED: 401,
  INVALID_TOKEN: 401,
  invalid_token: 401,
  LOGIN_REQUIRED: 401,
  REDLINE_BLOCKED: 403,
  READONLY_MACHINE: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ENOENT: 404,
  THREAD_NOT_FOUND: 404,
  ACCOUNT_NOT_FOUND: 404,
  SNAPSHOT_NOT_FOUND: 404,
  MODEL_NOT_FOUND: 404,
  model_not_found: 404,
  TICKET_NOT_FOUND: 404,
  MIGRATION_PENDING: 409,
  REVISION_CONFLICT: 409,
  CONFLICT: 409,
  LOCK_BUSY: 409,
  STALE_BASELINE: 409,
  GAVEL_TICKET_INVALID: 409,
  MIGRATION_BATCH_LOCKED: 409,
  GONE: 410,
  ROUTE_RETIRED: 410,
  GAVEL_REQUIRED: 428,
  SETTINGS_CORRUPT_JSON: 500,
  SETTINGS_READ_ERROR: 500,
  SETTINGS_INVALID_ROOT: 500,
  SETTINGS_INVALID_READONLY_MODE: 500,
  STORAGE_CORRUPT_JSON: 500,
  STORAGE_READ_ERROR: 500,
  UPSTREAM_ERROR: 502,
  BAD_GATEWAY: 502,
  GATEWAY_UNREACHABLE: 502,
  KERNEL_UNREACHABLE: 502,
  kernel_unreachable: 502,
  UPSTREAM_UNREACHABLE: 502,
  upstream_unreachable: 502,
  ECONNREFUSED: 502,
  EHOSTUNREACH: 502,
  ENETUNREACH: 502,
  ENOTFOUND: 502,
  ECONNRESET: 502,
  EAI_AGAIN: 502,
  SERVICE_UNAVAILABLE: 503,
  MODULE_DEGRADED: 503,
  TIMEOUT: 504,
  GATEWAY_TIMEOUT: 504,
  gateway_timeout: 504,
  ETIMEDOUT: 504,
  ABORT_ERR: 504,
  UND_ERR_CONNECT_TIMEOUT: 504,
  UND_ERR_HEADERS_TIMEOUT: 504,
  UND_ERR_BODY_TIMEOUT: 504,
});

export class StructuredHttpError extends Error {
  readonly status: number;
  readonly statusCode: number;
  readonly code: string;
  readonly category?: ErrorCategory;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(opts: {
    message: string;
    code: string;
    status?: number;
    category?: ErrorCategory;
    hint?: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "StructuredHttpError";
    const resolved = validStatus(opts.status) ?? ERROR_CODE_TO_HTTP_STATUS[opts.code] ?? 500;
    this.status = resolved;
    this.statusCode = resolved;
    this.code = opts.code;
    this.category = opts.category;
    this.hint = opts.hint;
    this.details = opts.details;
  }
}

export function createStructuredError(opts: ConstructorParameters<typeof StructuredHttpError>[0]): StructuredHttpError {
  return new StructuredHttpError(opts);
}

/**
 * Deterministic HTTP status resolution from structured error fields (`status`, `statusCode`, `code`, `errorEnvelope`).
 * Never infers HTTP status codes via fragile Chinese/English message regexes.
 */
export function resolveHttpStatusFromError(err: unknown, fallbackStatus = 500): number {
  if (err && typeof err === "object") {
    const rec = err as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      errorEnvelope?: { status?: unknown; category?: unknown; code?: unknown };
    };
    const explicit = validStatus(rec.status) ?? validStatus(rec.statusCode);
    if (explicit !== undefined) return explicit;

    if (typeof rec.code === "string") {
      const mapped = ERROR_CODE_TO_HTTP_STATUS[rec.code] ?? ERROR_CODE_TO_HTTP_STATUS[rec.code.toUpperCase()];
      if (mapped !== undefined) return mapped;
    }

    const envStatus = validStatus(rec.errorEnvelope?.status);
    if (envStatus !== undefined) return envStatus;
    if (typeof rec.errorEnvelope?.code === "string") {
      const mapped =
        ERROR_CODE_TO_HTTP_STATUS[rec.errorEnvelope.code] ??
        ERROR_CODE_TO_HTTP_STATUS[rec.errorEnvelope.code.toUpperCase()];
      if (mapped !== undefined) return mapped;
    }
    switch (rec.errorEnvelope?.category) {
      case "login_expired":
        return 401;
      case "model_missing":
        return 404;
      case "quota_exhausted":
      case "overloaded":
        return 429;
      case "timeout":
        return 504;
      case "network":
      case "all_candidates_failed":
        return 502;
    }
  }
  return validStatus(fallbackStatus) ?? 500;
}

function defaultErrorCodeForStatus(status: number): string | undefined {
  switch (status) {
    case 400:
      return STRUCTURED_ERROR_CODES.INVALID_REQUEST;
    case 401:
      return STRUCTURED_ERROR_CODES.UNAUTHORIZED;
    case 403:
      return STRUCTURED_ERROR_CODES.FORBIDDEN;
    case 404:
      return STRUCTURED_ERROR_CODES.NOT_FOUND;
    case 409:
      return STRUCTURED_ERROR_CODES.CONFLICT;
    case 428:
      return STRUCTURED_ERROR_CODES.GAVEL_REQUIRED;
    case 502:
      return STRUCTURED_ERROR_CODES.BAD_GATEWAY;
    case 503:
      return STRUCTURED_ERROR_CODES.SERVICE_UNAVAILABLE;
    case 504:
      return STRUCTURED_ERROR_CODES.TIMEOUT;
    default:
      return undefined;
  }
}

function formatZodIssuesSummary(err: unknown): string | undefined {
  if (!(err instanceof Error) || err.name !== "ZodError") return undefined;
  const issues = (err as { issues?: unknown }).issues;
  if (!Array.isArray(issues) || issues.length === 0) return undefined;
  const parts = issues.slice(0, 3).map((issue) => {
    const rec = issue && typeof issue === "object" ? (issue as { path?: unknown; message?: unknown }) : {};
    const path = Array.isArray(rec.path) && rec.path.length ? rec.path.join(".") : "";
    const msg = typeof rec.message === "string" ? rec.message : "Invalid input";
    return path ? `${path}: ${msg}` : msg;
  });
  return `参数校验失败：${parts.join("; ")}`;
}

const GAVEL_DESKTOP_HINT =
  "高风险操作仅限桌面端人工确认：请前往 Syn 桌面端确认落槌票据后再重试（CLI/API 无法直接确认，避免后续 409）。";

export function toHttpErrorPayload(
  err: unknown,
  fallbackStatus = 500,
): {
  status: number;
  body: {
    error: string;
    status: number;
    code?: string | number;
    category?: ErrorCategory;
    hint?: string;
    errorEnvelope?: ErrorEnvelope;
  };
} {
  const zodSummary = formatZodIssuesSummary(err);
  const status = zodSummary ? 400 : resolveHttpStatusFromError(err, fallbackStatus);
  const rawMessage = zodSummary ?? (err instanceof Error ? err.message : String(err ?? "Internal error"));
  const error = sanitizeErrorText(rawMessage) || "Internal error";
  const rec = (err && typeof err === "object" ? err : {}) as {
    code?: unknown;
    category?: unknown;
    hint?: unknown;
    errorEnvelope?: unknown;
  };
  const safeCode =
    sanitizePublicErrorCode(rec.code) ??
    (zodSummary ? STRUCTURED_ERROR_CODES.VALIDATION_FAILED : defaultErrorCodeForStatus(status));
  const catParsed = ErrorCategory.safeParse(rec.category);
  const rawHint =
    typeof rec.hint === "string" && rec.hint.trim()
      ? sanitizeErrorText(rec.hint)
      : status === 428 || safeCode === STRUCTURED_ERROR_CODES.GAVEL_REQUIRED
        ? GAVEL_DESKTOP_HINT
        : undefined;
  const safeEnv =
    sanitizePublicErrorEnvelope(rec.errorEnvelope, { statusHint: status }) ??
    buildErrorEnvelope({
      code: safeCode,
      message: error,
      status,
      source: "kernel",
    });
  return {
    status,
    body: {
      error,
      status,
      ...(safeCode !== undefined ? { code: safeCode } : {}),
      ...(catParsed.success ? { category: catParsed.data } : {}),
      ...(rawHint ? { hint: rawHint } : {}),
      errorEnvelope: safeEnv,
    },
  };
}
