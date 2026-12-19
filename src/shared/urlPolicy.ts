const PRESIGNED_QUERY_PARAM_RE =
  /^(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|GoogleAccessId)$/i;
const PRESIGNED_DIAGNOSTIC_SENSITIVE_PARAM_RE =
  /^(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|GoogleAccessId|sig|signature|token)$/i;
const HTTP_URL_CANDIDATE_RE = /https?:\/\/(?:\[REDACTED\]|[^\s"'`<>)\]])+/gi;

const STANDARD_OAUTH_QUERY_KEYS = new Set([
  "response_type",
  "response_mode",
  "client_id",
  "redirect_uri",
  "state",
  "nonce",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "prompt",
  "audience",
  "access_type",
  "include_granted_scopes",
  "enable_granular_consent",
  "login_hint",
  "hd",
  "domain_hint",
  "resource",
  "acr_values",
  "max_age",
  "ui_locales",
  "claims",
  "display",
  "originator",
]);

export const FORBIDDEN_OAUTH_QUERY_KEY_RE =
  /^(?:client_secret|access_token|refresh_token|id_token|password|passwd|api_key|apikey|secret|token|key|code)$/i;

/**
 * Transport-layer passthrough helper.
 * Business transport payloads (presigned URLs, MCP tool arguments/results,
 * chat completion streams, JobQueue payloads) MUST use verbatim passthrough
 * and MUST NOT invoke display redaction helpers.
 */
export function preserveTransportValue<T>(value: T): T {
  return value;
}

/**
 * Transport-layer verbatim text passthrough.
 */
export function preserveTransportText(text: string): string {
  return text;
}

/**
 * Detects presigned object-storage / upload / signed download URLs whose query
 * string is cryptographically bound by signature parameters (AWS S3, GCS,
 * Azure SAS, Runway/Cloudflare/etc. ?sig=&token= / ?signature=).
 */
export function isPresignedUrl(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (!url.search) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => PRESIGNED_QUERY_PARAM_RE.test(k))) return true;
  const lower = new Set(keys.map((k) => k.toLowerCase()));
  const hasSig = lower.has("sig") || lower.has("signature");
  const hasExpiryOrSas =
    lower.has("expires") ||
    lower.has("exp") ||
    lower.has("sv") ||
    lower.has("se") ||
    lower.has("sp") ||
    lower.has("token") ||
    lower.has("upload");
  return hasSig && hasExpiryOrSas;
}

/**
 * Tier 1 diagnostic copy scrubber for presigned URLs: preserves scheme, host,
 * path, and non-sensitive troubleshooting parameters (e.g. Expires, X-Amz-Date,
 * X-Amz-SignedHeaders, requestId) while replacing signature/authorization
 * parameter values with `[REDACTED]`.
 */
export function scrubPresignedUrlsForDiagnostic(text: string): string {
  if (!text || !/https?:\/\//i.test(text)) return text;
  return text.replace(HTTP_URL_CANDIDATE_RE, (rawMatch) => {
    const candidate = rawMatch.replace(/[.,;!?]+$/, "");
    const trailing = rawMatch.slice(candidate.length);
    if (!isPresignedUrl(candidate)) return rawMatch;
    const qIdx = candidate.indexOf("?");
    if (qIdx < 0) return rawMatch;
    const hashIdx = candidate.indexOf("#", qIdx);
    const base = candidate.slice(0, qIdx + 1);
    const query = hashIdx >= 0 ? candidate.slice(qIdx + 1, hashIdx) : candidate.slice(qIdx + 1);
    const fragment = hashIdx >= 0 ? candidate.slice(hashIdx) : "";
    const scrubbedQuery = query
      .split("&")
      .map((part) => {
        const eqIdx = part.indexOf("=");
        if (eqIdx < 0) return part;
        const rawKey = part.slice(0, eqIdx);
        const decodedKey = rawKey
          .replace(/\+/g, " ")
          .replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return PRESIGNED_DIAGNOSTIC_SENSITIVE_PARAM_RE.test(decodedKey) ? `${rawKey}=[REDACTED]` : part;
      })
      .join("&");
    return `${base}${scrubbedQuery}${fragment}${trailing}`;
  });
}

/**
 * Validates public MCP OAuth authorization URLs while permitting standard
 * OAuth 2.0 / OIDC query parameters (including nonce, login_hint, hd, prompt,
 * access_type, resource, etc.) and rejecting embedded secrets/userinfo/fragments.
 */
export function isPublicMcpOAuthUrl(raw: string): boolean {
  const safeUrl = (value: string) => {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      )
    ) {
      throw new Error("Invalid OAuth URL");
    }
    return url;
  };
  try {
    const url = safeUrl(raw);
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length) return false;
    return [...url.searchParams].every(([key, value]) => {
      if (key === "redirect_uri") return !safeUrl(value).search;
      if (key === "resource") {
        const resource = safeUrl(value);
        return [...resource.searchParams].every(([k]) => !FORBIDDEN_OAUTH_QUERY_KEY_RE.test(k));
      }
      if (STANDARD_OAUTH_QUERY_KEYS.has(key)) return true;
      return /^[a-z][a-z0-9_]{0,40}$/i.test(key) && !FORBIDDEN_OAUTH_QUERY_KEY_RE.test(key);
    });
  } catch {
    return false;
  }
}
