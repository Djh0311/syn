// @ts-expect-error Node also imports redaction.ts directly via blackbox.ts and requires the .ts extension.
import { isPresignedUrl, preserveTransportText, preserveTransportValue, scrubPresignedUrlsForDiagnostic } from "./urlPolicy.ts";

export { isPresignedUrl, preserveTransportText, preserveTransportValue };

const apiCredential =
  /sntr[ysu]_[A-Za-z0-9_=-]{20,}|syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIzaSy[A-Za-z0-9_-]{33}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|(?:(?<![\w])|(?<=(?<!\\)(?:\\\\)*\\(?:[nrtbf]|u[0-9a-fA-F]{4})))(?:cog|new1)_[A-Za-z0-9]{20,}/;
const highConfidenceApiCredential =
  /sntr[ysu]_[A-Za-z0-9_=-]{20,}|syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIzaSy[A-Za-z0-9_-]{33}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{28,}|gh[pousr]_[A-Za-z0-9]{20,}|(?:(?<![\w])|(?<=(?<!\\)(?:\\\\)*\\(?:[nrtbf]|u[0-9a-fA-F]{4})))(?:cog|new1)_[A-Za-z0-9]{20,}/;
const jwt = /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]{20,}|eyJ[\w-]*\.[\w-]+\.[\w-]+/;
const webhook = /(?:https?:\/\/)?open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,}/;
const opaque = new RegExp([apiCredential, jwt, webhook].map((pattern) => pattern.source).join("|"), "g");
const pemHeader = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const pemFooter = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const hidden = "[REDACTED]";

// Explicit credential key names ONLY (never match --max-tokens, uploadToken, nextPageToken, pageToken, etc.).
const credentialKey =
  /(?<![A-Za-z0-9_-])(?:(?:secret[_-]?)?access[_-]?key|private[_-]?key|(?:revoked|active)Tokens|(?:access[_-]?|refresh[_-]?|id[_-]?|auth[_-]?|session[_-]?|bearer[_-]?|oauth[_-]?|api[_-]?|client[_-]?)token(?!s\b)|(?<![A-Za-z0-9_-])token(?!(?:s\b|[ \t]+(?:usage|count|limit|budget|cost|rate|total|left|remaining|used|window|stats|size|length|ratio|speed|per)\b))|api[ _-]?key|apikey|密钥|密码|口令|(?:client[_-]?)?secret|password|passwd|(?:proxy[_-]?)?authorization|(?:set[_-])?cookie)/i;
const sensitiveObjectKey =
  /^(?:(?:secret[_-]?)?access[_-]?key|private[_-]?key|(?:revoked|active)Tokens|(?:access|refresh|id|auth|session|bearer|oauth|api|client)[_-]?token|token|api[ _-]?key|apikey|密钥|密码|口令|(?:.*[_-])?secret|password|passwd|authorization|proxy[_-]?authorization|set[_-]?cookie|cookie)$/i;

export function isSensitiveKey(key: string): boolean {
  return (
    sensitiveObjectKey.test(key) ||
    /credential|^auth(?:orization|[_-]?(?:token|secret|key|header|password|cookie))?$/i.test(key)
  );
}

const secretAssignments = new RegExp("(?:" + credentialKey.source + ")" + /["'`]?[^\r\n:=：]{0,8}?[:=：][ \t]*/.source, "gi");
const standaloneKey = new RegExp(/^\s*["'`]?/.source + "(?:" + credentialKey.source + ")" + /["'`]?\s*$/.source, "i");
const namedCookieToken = /(\b(?:__Host-[\w.-]+|__Secure-[\w.-]+|session[_-]?id|sid|auth[_-]?token|csrf[_-]?token)=)([^\s;"'`,&]{8,})/gi;
const oauthCallbackQuery = /([?&](?:code|state)=)(?!\[REDACTED\])([^&#\s"'`<>)\]]+)/gi;
const loopbackCallbackStateUrlRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/[^\s"'`<>)\]]*[?&]state=/i;
const urlSegmentForOAuthRe = /https?:\/\/[^\s"'`<>)\]]+/gi;
function redactOAuthCallbackQuery(text: string): string {
  if (!/[?&](?:code|state)=/i.test(text)) return text;
  if (!/https?:\/\//i.test(text)) {
    return /[?&]code=/i.test(text)
      ? text.replace(oauthCallbackQuery, (_m, prefix: string) => prefix + hidden)
      : text;
  }
  return text.replace(urlSegmentForOAuthRe, (urlToken) => {
    if (!/[?&](?:code|state)=/i.test(urlToken)) return urlToken;
    const hasAuthCode = /[?&]code=/i.test(urlToken);
    const isLoopbackCallback =
      !hasAuthCode &&
      loopbackCallbackStateUrlRe.test(urlToken) &&
      !/[?&](?:redirect_uri|response_type)=/i.test(urlToken);
    if (!hasAuthCode && !isLoopbackCallback) return urlToken;
    return urlToken.replace(oauthCallbackQuery, (_m, prefix: string) => prefix + hidden);
  });
}
const imagePayloadHeader = /(?:[Dd][Aa][Tt][Aa]:[Ii][Mm][Aa][Gg][Ee]\/(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp]|[Gg][Ii][Ff]|[Ss][Vv][Gg]\+[Xx][Mm][Ll]);[Bb][Aa][Ss][Ee]64,|iVBORw0KGg|\/9j\/[w-z0-9+/][A-Za-z0-9+/]{3,}|R0lGOD[dDlL]h|UklGR)/;
const imagePayloadLineTail = /(?:[Dd][Aa][Tt][Aa]:[Ii][Mm][Aa][Gg][Ee]\/(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp]|[Gg][Ii][Ff]|[Ss][Vv][Gg]\+[Xx][Mm][Ll]);[Bb][Aa][Ss][Ee]64,|iVBORw0KGg|\/9j\/[w-z0-9+/][A-Za-z0-9+/]{3,}|R0lGOD[dDlL]h|UklGR)[A-Za-z0-9+/]*$/;
const imagePayloadStripRe = /(?:[Dd][Aa][Tt][Aa]:[Ii][Mm][Aa][Gg][Ee]\/(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp]|[Gg][Ii][Ff]|[Ss][Vv][Gg]\+[Xx][Mm][Ll]);[Bb][Aa][Ss][Ee]64,|iVBORw0KGg|\/9j\/[w-z0-9+/][A-Za-z0-9+/]{3,}|R0lGOD[dDlL]h|UklGR)[A-Za-z0-9+/]*={0,2}/g;
const httpUrlCandidateRe = /https?:\/\/(?:\[REDACTED\]|[^\s"'`<>)\]])+/gi;

function maskPresignedUrlsForScan(text: string): { masked: string; restore: (s: string) => string } {
  const saved: string[] = [];
  const masked = text.replace(httpUrlCandidateRe, (match) => {
    if (!isPresignedUrl(match)) return match;
    const idx = saved.length;
    saved.push(match);
    return `__SYN_PRESIGNED_URL_${idx}__`;
  });
  return {
    masked,
    restore: (s: string) => s.replace(/__SYN_PRESIGNED_URL_(\d+)__/g, (_, i) => saved[Number(i)] ?? _),
  };
}

// Keep only parser state across lines, never an unfinished secret value.
export function createRedactLineState() {
  return { pending: false, depth: 0, quote: "", pem: false, splitKey: false, pendingHeader: false, inImagePayload: false };
}
export type RedactLineState = ReturnType<typeof createRedactLineState>;

function consumeValue(text: string, start: number, state: RedactLineState) {
  let i = start;
  if (state.pending) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i === text.length) return i;
    state.pending = false;
    if (!"[\"'{`".includes(text[i])) {
      while (i < text.length && !/\s/.test(text[i])) i++;
      return i;
    }
  }
  for (; i < text.length; i++) {
    const ch = text[i];
    if (state.quote) {
      if (ch === "\\") i++;
      else if (ch === state.quote) {
        state.quote = "";
        if (!state.depth) return i + 1;
      }
    } else if ('"\'`'.includes(ch)) state.quote = ch;
    else if (ch === "[" || ch === "{") state.depth++;
    else if ((ch === "]" || ch === "}") && --state.depth <= 0) return i + 1;
  }
  return text.length;
}

function unclosedQuoteBefore(text: string, end: number): string {
  let quote = "";
  for (let i = 0; i < end; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
  }
  return quote;
}

/**
 * Mask a complete non-JSON Cookie/Set-Cookie/Authorization header value for display/logging.
 */
function redactHeaderValues(line: string): string {
  const header = /\b(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)(["']?)\s*[:=]/gi;
  let out = "";
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = header.exec(line))) {
    const keyQuoted = !!match[1];
    let valueStart = header.lastIndex;
    while (valueStart < line.length && /[ \t]/.test(line[valueStart])) valueStart++;
    if (valueStart >= line.length) continue;
    if (keyQuoted || line[valueStart] === "[" || line[valueStart] === "{") continue;
    if (
      (line[valueStart] === '"' || line[valueStart] === "'" || line[valueStart] === "`") &&
      ["[", "{"].includes(line[valueStart + 1] ?? "")
    ) {
      continue;
    }
    const wrapper = unclosedQuoteBefore(line, match.index);
    let end = line.length;
    if (wrapper) {
      for (let i = valueStart; i < line.length; i++) {
        if (line[i] === "\\") {
          i++;
          continue;
        }
        if (line[i] === wrapper) {
          end = i;
          break;
        }
      }
    } else {
      const authorization = /authorization/i.test(match[0]);
      for (let i = valueStart; i < line.length; i++) {
        if (!/\s/.test(line[i])) continue;
        const before = line.slice(valueStart, i).trimEnd();
        const cookieContinues = before.endsWith(";");
        const schemeContinues = authorization && /^(?:Bearer|Basic)$/i.test(before);
        if (!cookieContinues && !schemeContinues) {
          end = i;
          break;
        }
      }
    }
    out += line.slice(pos, valueStart) + hidden;
    pos = end;
    header.lastIndex = end;
  }
  return out + line.slice(pos);
}

/**
 * Display-only line redaction (for logs, audit UI, and error diagnostics).
 * Never call this on business transport payloads.
 */
export function redactLine(line: string, state: RedactLineState = createRedactLineState()): string {
  if (state.inImagePayload) {
    const cont = /^[ \t]*([A-Za-z0-9+/]+)(={0,2})/.exec(line);
    if (cont) {
      const rest = line.slice(cont[0].length);
      if (cont[2].length > 0) {
        state.inImagePayload = false;
      }
      if (!rest.trim()) {
        return "[image omitted]";
      }
      state.inImagePayload = false;
      line = rest;
    } else if (line.trim()) {
      state.inImagePayload = false;
    }
  }
  if (state.pem || pemHeader.test(line)) {
    state.pem = !pemFooter.test(line);
    return hidden;
  }
  if (imagePayloadLineTail.test(line)) {
    state.inImagePayload = true;
  }
  const { masked: presignedSafe, restore } = maskPresignedUrlsForScan(redactImageData(line));
  line = redactHeaderValues(presignedSafe);
  const separator = state.splitKey ? /^\s*[:=：][ \t]*/.exec(line)?.[0] : undefined;
  if (line.trim()) state.splitKey = standaloneKey.test(line);
  if (separator) {
    state.pending = true;
    line = line.slice(separator.length);
  }
  if (state.pendingHeader && line.trim()) {
    state.pendingHeader = false;
    if (!/^\s*[[{"']/.test(line)) {
      state.pending = false;
      return hidden;
    }
  }
  if (/\b(?:authorization|cookie)["']?\s*[:=]\s*$|\bBearer\s*$/i.test(line)) state.pendingHeader = true;
  const unclosedHeaderQuote = /\b(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)["']?\s*[:=][ \t]*(["'`])(?![^\r\n]*\1)/i.exec(line)?.[1];
  const headerValueMasked =
    !!unclosedHeaderQuote &&
    /\b(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)["']?\s*[:=](?![ \t]*["'`]?[[{])[ \t]*["'`]?[^"'`\r\n[{]+/i.test(line);
  const text = redactOAuthCallbackQuery(line)
    .replace(namedCookieToken, "$1" + hidden)
    .replace(/(\bBearer[ \t]+)[^\s"'\x60,;]+/gi, "$1" + hidden)
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/?#]+@/gi, "$1" + hidden + "@")
    .replace(opaque, hidden);
  if (unclosedHeaderQuote && !state.quote) state.quote = unclosedHeaderQuote;
  if (headerValueMasked) return restore(text);
  const fields = new RegExp(secretAssignments);
  let out = "";
  let pos = 0;
  if (state.pending || state.depth || state.quote) {
    pos = consumeValue(text, 0, state);
    out = (separator ?? "") + hidden;
  }
  fields.lastIndex = pos;
  while (fields.exec(text)) {
    out += text.slice(pos, fields.lastIndex) + hidden;
    state.pending = true;
    pos = consumeValue(text, fields.lastIndex, state);
    fields.lastIndex = pos;
  }
  const result = (out + text.slice(pos))
    .replace(/(--?(?:token|auth-token|access-token|api[-_]?key|secret|password)[ \t]+)(?!-)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1" + hidden)
    .replace(/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/g, "$1=" + hidden);
  return restore(result);
}

/**
 * Display-only secret redaction for logs, audit history, and diagnostic UI.
 * Never use for business transport payloads.
 */
export function redactSecrets(text: string): string {
  const state = createRedactLineState();
  return text.split("\n").map((line) => redactLine(line, state)).join("\n");
}

export const redactForDisplay = redactSecrets;

const secretPatterns = {
  接口密钥: highConfidenceApiCredential,
  JWT: jwt,
  Webhook: webhook,
};

/**
 * High-confidence secret check: detects ONLY PEM private key blocks and
 * explicit platform/provider key prefixes (sk-, gh[pousr]_, github_pat_,
 * xox[baprs]-, AKIA..., eyJ..., syn_*_, sntr[ysu]_, cog_, new1_, Feishu webhook).
 * Presigned URLs and ordinary CLI flags (--max-tokens=4096), k8s-secret names,
 * ?token= query parameters, and 16-digit numeric IDs are never flagged.
 */
export function checkSecrets(text: string) {
  const { masked } = maskPresignedUrlsForScan(text);
  const matches = Object.entries(secretPatterns)
    .filter(([, pattern]) => pattern.test(masked))
    .map(([label]) => label);
  if (pemHeader.test(masked)) matches.push("私钥");
  return { ok: matches.length === 0, matches };
}

const sensitiveFlag = /^(?:-p|--?(?:auth[-_]token|access[-_]token|token|password|passwd|api[-_]?key|secret))$/i;

/**
 * Display-only structured object redaction (for logs, audit records, and UI).
 * Never use for business transport payloads (preserves uploadToken, nextPageToken, uploadUrl).
 */
export function redactValue<T>(value: T): T {
  const ancestors = new WeakSet<object>();
  function visit(item: unknown): unknown {
    if (typeof item === "string") return redactSecrets(item);
    if (item === null || typeof item !== "object") return item;
    if (item instanceof URL) {
      const redactedHref = redactSecrets(item.href);
      return redactedHref === item.href ? item : redactedHref;
    }
    if (Buffer.isBuffer(item)) {
      const text = item.toString("utf8");
      const redacted = redactSecrets(text);
      return redacted === text ? item : Buffer.from(redacted, "utf8");
    }
    if (ancestors.has(item)) return "[Circular]";
    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        return item.map((arg, index) => {
          const previous = item[index - 1];
          return typeof previous === "string" && sensitiveFlag.test(previous) ? hidden : visit(arg);
        });
      }
      const keys =
        item instanceof Error
          ? new Set([...Object.keys(item), "name", "message", "stack", ...("cause" in item ? ["cause"] : [])])
          : Object.keys(item);
      return Object.fromEntries(
        Array.from(keys, (key) => [
          key,
          sensitiveObjectKey.test(key) ? hidden : visit(Reflect.get(item, key)),
        ]),
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return visit(value) as T;
}

export const redactValueForDisplay = redactValue;

export function redactError(err: unknown): string {
  if (err instanceof Error) return redactSecrets(err.stack ?? err.message);
  return typeof err === "object" ? JSON.stringify(redactValue(err)) : redactSecrets(String(err));
}

export function containsSyncCredential(raw: string): boolean {
  return !checkSecrets(raw).ok;
}

// Retain enough lookahead at an oversized line boundary to recognize split keys.
export function scanOversizedPrefix(line: string, state: RedactLineState) {
  let cut = line.length - 128;
  for (const match of line.slice(cut - 64).matchAll(secretAssignments)) {
    const begin = line.length - 192 + match.index;
    if (begin < cut && begin + match[0].length > cut) {
      cut = begin;
      break;
    }
  }
  while (cut > 1 && cut > line.length - 256 && line[cut - 1] === "\\") cut--;
  redactLine(line.slice(0, cut), state);
  return line.slice(cut);
}

/** Diagnostic streams from image-capable adapters can echo an entire input block. */
export function redactImageData(text: string) {
  return text.replace(imagePayloadStripRe, "[image omitted]");
}

export type RedactionTier = "diagnostic" | "business" | "targeted";
export type RedactionExitKind = "gateway" | "kernel" | "mcp-cli" | "renderer";

export interface RedactionOptions {
  extraMask?: (text: string) => string;
  extraValues?: readonly string[];
  getSecretValues?: () => Iterable<string>;
}

export interface TargetedPayload<T> {
  readonly tier: "targeted";
  readonly value: T;
  readonly recipient?: string;
  unwrap(): T;
  toDiagnosticCopy(): T;
}

const MIN_GLOBAL_SECRET_LEN = 6;
const MAX_GLOBAL_REGISTERED_SECRETS = 8192;
const BENIGN_REGISTERED_LITERALS = new Set([
  "bearer",
  "basic",
  "true",
  "false",
  "null",
  "undefined",
  "[redacted]",
]);
const registeredSecrets = new Set<string>();
const registeredSecretProviders = new Set<() => Iterable<string>>();
let registeredSecretsVersion = 0;
let cachedBaseVersion = -1;
let cachedBaseSecrets: readonly string[] = [];
let cachedBaseTestRe: RegExp | null = null;
const JSON_ESCAPE_CHECK_RE = /[\\"\u0000-\u001f]/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const MAX_COMPILED_SECRET_REGEX = 512;

function invalidateBaseSecretsCache(): void {
  registeredSecretsVersion++;
  cachedBaseVersion = -1;
}

/** Current monotonic version of globally registered redaction secrets. */
export function getRedactionSecretsVersion(): number {
  return registeredSecretsVersion;
}

/** Returns true when dynamic secret provider callbacks are registered. */
export function hasDynamicRedactionSecretProviders(): boolean {
  return registeredSecretProviders.size > 0;
}

function buildSecretTestRegex(secrets: readonly string[]): RegExp | null {
  if (secrets.length === 0 || secrets.length > MAX_COMPILED_SECRET_REGEX) return null;
  try {
    return new RegExp(secrets.map((s) => s.replace(REGEX_META_RE, "\\$&")).join("|"));
  } catch {
    return null;
  }
}

/** Register known secret-box ground-truth values for cross-exit & cross-chunk redaction. */
export function registerRedactionSecrets(values: Iterable<string>): () => void {
  const added: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    if (raw.length < MIN_GLOBAL_SECRET_LEN) continue;
    if (/^https?:\/\//i.test(raw) || BENIGN_REGISTERED_LITERALS.has(raw.toLowerCase())) continue;
    if (!registeredSecrets.has(raw)) {
      registeredSecrets.add(raw);
      added.push(raw);
      while (registeredSecrets.size > MAX_GLOBAL_REGISTERED_SECRETS) {
        const oldest = registeredSecrets.values().next().value;
        if (oldest === undefined) break;
        registeredSecrets.delete(oldest);
      }
    }
  }
  if (added.length > 0) invalidateBaseSecretsCache();
  return () => {
    let deleted = false;
    for (const v of added) {
      if (registeredSecrets.delete(v)) deleted = true;
    }
    if (deleted) invalidateBaseSecretsCache();
  };
}

/** Register a callback supplying dynamic known secret-box values (returns disposer). */
export function registerRedactionSecretProvider(provider: () => Iterable<string>): () => void {
  registeredSecretProviders.add(provider);
  invalidateBaseSecretsCache();
  return () => {
    if (registeredSecretProviders.delete(provider)) invalidateBaseSecretsCache();
  };
}

function addSecretWithJsonEscaped(all: Set<string>, val: unknown): void {
  if (typeof val !== "string" || val.length === 0) return;
  all.add(val);
  if (JSON_ESCAPE_CHECK_RE.test(val)) {
    const jsonEscaped = JSON.stringify(val).slice(1, -1);
    if (jsonEscaped && jsonEscaped !== val) all.add(jsonEscaped);
  }
}

function resolveEffectiveSecretsWithMatcher(options?: RedactionOptions): {
  secrets: readonly string[];
  testRe: RegExp | null;
} {
  const hasOptionSecrets = Boolean(options?.extraValues?.length || options?.getSecretValues);
  if (!hasOptionSecrets && registeredSecretProviders.size === 0) {
    if (cachedBaseVersion !== registeredSecretsVersion) {
      if (registeredSecrets.size === 0) {
        cachedBaseSecrets = [];
        cachedBaseTestRe = null;
      } else {
        const all = new Set<string>();
        for (const v of registeredSecrets) addSecretWithJsonEscaped(all, v);
        cachedBaseSecrets = [...all].sort((a, b) => b.length - a.length);
        cachedBaseTestRe = buildSecretTestRegex(cachedBaseSecrets);
      }
      cachedBaseVersion = registeredSecretsVersion;
    }
    return { secrets: cachedBaseSecrets, testRe: cachedBaseTestRe };
  }
  const all = new Set<string>();
  for (const v of registeredSecrets) addSecretWithJsonEscaped(all, v);
  for (const provider of registeredSecretProviders) {
    for (const v of provider()) addSecretWithJsonEscaped(all, v);
  }
  if (options?.extraValues) {
    for (const v of options.extraValues) addSecretWithJsonEscaped(all, v);
  }
  if (options?.getSecretValues) {
    for (const v of options.getSecretValues()) addSecretWithJsonEscaped(all, v);
  }
  const secrets = [...all].sort((a, b) => b.length - a.length);
  return { secrets, testRe: buildSecretTestRegex(secrets) };
}

function collectEffectiveSecrets(options?: RedactionOptions): readonly string[] {
  return resolveEffectiveSecretsWithMatcher(options).secrets;
}

function containsRegisteredSecret(text: string, secrets: readonly string[], testRe: RegExp | null): boolean {
  if (!text || secrets.length === 0) return false;
  if (testRe !== null) return testRe.test(text);
  for (let i = 0; i < secrets.length; i++) {
    if (text.includes(secrets[i])) return true;
  }
  return false;
}

function maskRegisteredValues(text: string, secrets: readonly string[], testRe: RegExp | null = null): string {
  if (!text || secrets.length === 0) return text;
  if (testRe !== null && !testRe.test(text)) return text;
  let out = text;
  for (const val of secrets) {
    if (out.includes(val)) out = out.split(val).join(hidden);
  }
  return out;
}

const pendingKeywordTail =
  /(?:bearer|basic|(?:proxy-)?authorization|set-cookie|cookie|(?:secret[_-]?)?access[_-]?key|private[_-]?key|(?:revoked|active)Tokens|(?:access[_-]?|refresh[_-]?|id[_-]?|auth[_-]?|session[_-]?|bearer[_-]?|oauth[_-]?|api[_-]?|client[_-]?)token(?!s\b)|(?<![A-Za-z0-9_-])token(?!s\b)|api[ _-]?key|apikey|密钥|密码|口令|(?:client[_-]?)?secret|password|passwd)(?:["'`]?[^\r\n:=：]{0,8}?[:=：])?[ \t]*$|(?:-p|--?(?:auth[-_]token|access[-_]token|token|password|passwd|api[-_]?key|secret))[ \t]*$/i;

const PUBLIC_TRIGGER_HEADS = [
  "bearer", "basic", "authorization", "proxy-authorization", "cookie", "set-cookie",
  "token", "secret", "password", "passwd", "api", "access", "private", "refresh",
  "client", "session", "sid", "csrf", "密钥", "密码", "口令",
  "eyj", "-----begin", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
  "akia", "asia", "aizasy", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "syn_", "sntry_", "sntrs_", "sntru_",
  "cog_", "new1_", "data:", "ivborw0kgg", "/9j/", "r0lgod", "uklgr",
  "http://", "https://", "ws://", "wss://",
];

function trailingInlineSecretValue(buffer: string): number {
  const m = /(?:\b(?:bearer|basic)[ \t]+|(?:\b(?:proxy-)?authorization|\bset-cookie|\bcookie)["']?\s*[:=][ \t]*(?:bearer[ \t]+)?|(?:\b(?:secret[_-]?)?access[_-]?key|\bprivate[_-]?key|\b(?:revoked|active)tokens|\b(?:access[_-]?|refresh[_-]?|id[_-]?|auth[_-]?|session[_-]?|bearer[_-]?|oauth[_-]?|api[_-]?|client[_-]?)?token(?!s\b)|\bapi[ _-]?key|密钥|密码|口令|(?:\bclient[_-]?)?\bsecret|\bpassword|\bpasswd)["'`]?[^\r\n:=：]{0,8}?[:=：][ \t]*["'`]?)([A-Za-z0-9_+./=-]{1,8192})$/i.exec(buffer);
  return m ? buffer.length - m[1].length : -1;
}

function couldStartPublicTrigger(tail: string): boolean {
  if (!tail || tail === hidden || tail === "[image omitted]") return false;
  if (/[:=：\/"'`_-]|^\?|&|\+/.test(tail)) return true;
  const clean = tail.replace(/^["'`([{<]+/, "").toLowerCase();
  if (!clean) return false;
  return PUBLIC_TRIGGER_HEADS.some((head) => head.startsWith(clean) || clean.startsWith(head));
}

/**
 * Stateful cross-chunk / cross-line public projection sanitizer for diagnostic streams.
 */
export function createPublicStreamSanitizer(options?: RedactionOptions) {
  const lineState = createRedactLineState();
  const extraMask = options?.extraMask;
  let buffer = "";
  let inImage = false;

  const currentExtraValues = () => collectEffectiveSecrets(options);

  const sanitizeSegment = (raw: string, secrets: readonly string[]): string => {
    if (!raw) return "";
    const { masked, restore } = maskPresignedUrlsForScan(raw);
    let pre = maskRegisteredValues(masked, secrets);
    if (extraMask) pre = extraMask(pre);
    pre = restore(pre);
    const parts = pre.split("\n");
    return scrubPresignedUrlsForDiagnostic(parts.map((p) => redactImageData(redactLine(p, lineState))).join("\n"));
  };

  const hasExtraPrefixAtTail = (candidate: string, secrets: readonly string[]): boolean => {
    if (!secrets.length || !candidate) return false;
    for (const val of secrets) {
      const maxN = Math.min(val.length - 1, candidate.length);
      for (let n = maxN; n >= 1; n--) {
        if (candidate.endsWith(val.slice(0, n))) return true;
      }
    }
    return false;
  };

  function drain(finalFlush: boolean): string {
    const secrets = currentExtraValues();
    let out = "";
    for (;;) {
      if (inImage) {
        const bodyMatch = /^[A-Za-z0-9+/\r\n]*/.exec(buffer);
        const bodyLen = bodyMatch?.[0].length ?? 0;
        buffer = buffer.slice(bodyLen);
        if (!buffer.length) break;
        if (buffer[0] === "=") {
          if (buffer.length === 1 && !finalFlush) break;
          buffer = buffer.slice(buffer[1] === "=" ? 2 : 1);
          inImage = false;
          continue;
        }
        inImage = false;
      }

      const imgMatch = imagePayloadHeader.exec(buffer);
      if (imgMatch && imgMatch.index !== undefined) {
        const prefix = buffer.slice(0, imgMatch.index);
        if (prefix) out += sanitizeSegment(prefix, secrets);
        out += "[image omitted]";
        buffer = buffer.slice(imgMatch.index + imgMatch[0].length);
        inImage = true;
        continue;
      }

      if (finalFlush) {
        if (buffer) {
          out += sanitizeSegment(buffer, secrets);
          buffer = "";
        }
        break;
      }

      if (lineState.pending || lineState.pendingHeader || lineState.splitKey || lineState.pem || lineState.quote || lineState.depth > 0) {
        const nl = buffer.indexOf("\n");
        if (nl >= 0) {
          out += sanitizeSegment(buffer.slice(0, nl), secrets) + "\n";
          buffer = buffer.slice(nl + 1);
          continue;
        }
        if (buffer.length > 8192) {
          buffer = scanOversizedPrefix(buffer, lineState);
        }
        break;
      }

      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        out += sanitizeSegment(buffer.slice(0, newline), secrets) + "\n";
        buffer = buffer.slice(newline + 1);
        continue;
      }

      const sensitiveHeaderStart = buffer.search(/\b(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)["']?\s*[:=]/i);
      if (sensitiveHeaderStart >= 0) break;
      if (/-----BEGIN(?:[A-Z0-9 ]*(?:PRIVATE KEY)?-{0,5})?$/.test(buffer)) break;

      let safeCut = -1;
      const tailStart = buffer.search(/(?<!\S)\S+$/);
      const tail = tailStart < 0 ? "" : buffer.slice(tailStart);
      const fullLookback = buffer.slice(Math.max(0, buffer.length - 96));
      if (!couldStartPublicTrigger(tail) && !pendingKeywordTail.test(fullLookback) && !hasExtraPrefixAtTail(buffer, secrets) && trailingInlineSecretValue(buffer) < 0) {
        safeCut = buffer.length;
      } else {
        for (let i = buffer.length - 1; i >= 0; i--) {
          const ch = buffer[i];
          if (ch !== " " && ch !== "\t" && ch !== "\n") continue;
          const candidate = buffer.slice(0, i + 1);
          const lookback = buffer.slice(Math.max(0, i - 64), i + 1);
          if (pendingKeywordTail.test(lookback)) continue;
          if (hasExtraPrefixAtTail(candidate, secrets)) continue;
          safeCut = i + 1;
          break;
        }
      }

      if (safeCut > 0) {
        const head = buffer.slice(0, safeCut);
        buffer = buffer.slice(safeCut);
        if (head.endsWith("\n")) {
          out += sanitizeSegment(head.slice(0, -1), secrets) + "\n";
        } else {
          out += sanitizeSegment(head, secrets);
        }
        continue;
      }

      const lookbackKeep = Math.min(2048, Math.max(128, (secrets[0]?.length ?? 0) + 16));
      if (buffer.length > 4096) {
        let emitLen = buffer.length - lookbackKeep;
        const secretStart = trailingInlineSecretValue(buffer);
        if (secretStart >= 0 && emitLen > secretStart) emitLen = secretStart;
        if (emitLen > 0) {
          out += sanitizeSegment(buffer.slice(0, emitLen), secrets);
          buffer = buffer.slice(emitLen);
        }
      }
      break;
    }
    return out;
  }

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      buffer += chunk;
      return drain(false);
    },
    flush(): string {
      const out = drain(true);
      inImage = false;
      return out;
    },
  };
}

/**
 * Functional conversation streams pass user/agent content through verbatim
 * except for explicitly registered secret values and inline base64 image payloads.
 */
export function createExactStreamSanitizer(options?: RedactionOptions) {
  const extraMask = options?.extraMask;
  const imageHeads = [
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/jpg;base64,",
    "data:image/webp;base64,",
    "data:image/gif;base64,",
    "data:image/svg+xml;base64,",
    "iVBORw0KGg",
    "/9j/",
    "R0lGODdh",
    "R0lGODlh",
    "UklGR",
  ];
  let buffer = "";
  let inImage = false;
  let imagePadding = 0;

  const sanitizeSegment = (raw: string, secrets: readonly string[]): string => {
    const out = maskRegisteredValues(raw, secrets);
    return redactImageData(extraMask ? extraMask(out) : out);
  };

  const longestHeldSuffix = (text: string, secrets: readonly string[]): number => {
    let held = 0;
    const lower = text.toLowerCase();
    const tokenPrefix = (prefix: string, n: number, lowerCase = false) => {
      if (!n || n >= prefix.length || n > text.length) return false;
      const end = lowerCase ? lower : text;
      const expected = lowerCase ? prefix.toLowerCase() : prefix;
      if (!end.endsWith(expected.slice(0, n))) return false;
      const start = text.length - n;
      const boundary = start === 0 || !/[A-Za-z0-9_-]/.test(text[start - 1]);
      return boundary || n >= 4;
    };
    for (const head of imageHeads) {
      const max = Math.min(head.length - 1, text.length);
      for (let n = max; n > held; n--) if (tokenPrefix(head, n, true)) held = n;
    }
    for (const value of secrets) {
      const max = Math.min(value.length - 1, text.length);
      for (let n = max; n > held; n--) if (tokenPrefix(value, n)) held = n;
    }
    return held;
  };

  function consumeImageTail(): void {
    let end = 0;
    while (end < buffer.length) {
      const ch = buffer[end];
      if (imagePadding) {
        if (ch === "=" && imagePadding < 2) {
          imagePadding++;
          end++;
          continue;
        }
        break;
      }
      if (ch === "=") {
        imagePadding = 1;
        end++;
        continue;
      }
      if (/[A-Za-z0-9+/\r\n]/.test(ch)) {
        end++;
        continue;
      }
      break;
    }
    buffer = buffer.slice(end);
    if (buffer.length) {
      inImage = false;
      imagePadding = 0;
    }
  }

  function drain(finalFlush: boolean): string {
    const secrets = collectEffectiveSecrets(options);
    let out = "";
    for (;;) {
      if (inImage) {
        consumeImageTail();
        if (inImage) break;
      }

      const imgMatch = imagePayloadHeader.exec(buffer);
      if (imgMatch) {
        const prefix = buffer.slice(0, imgMatch.index);
        if (prefix) out += sanitizeSegment(prefix, secrets);
        out += "[image omitted]";
        buffer = buffer.slice(imgMatch.index + imgMatch[0].length);
        inImage = true;
        imagePadding = 0;
        continue;
      }

      if (finalFlush) {
        if (buffer) out += sanitizeSegment(buffer, secrets);
        buffer = "";
        break;
      }

      const held = longestHeldSuffix(buffer, secrets);
      const emitLen = buffer.length - held;
      if (emitLen > 0) {
        out += sanitizeSegment(buffer.slice(0, emitLen), secrets);
        buffer = buffer.slice(emitLen);
        continue;
      }
      const lookbackKeep = Math.min(2048, Math.max(128, (secrets[0]?.length ?? 0) + 16));
      if (buffer.length > 4096) {
        const emit = buffer.length - lookbackKeep;
        out += sanitizeSegment(buffer.slice(0, emit), secrets);
        buffer = buffer.slice(emit);
      }
      break;
    }
    return out;
  }

  return {
    push(chunk: string): string {
      buffer += chunk;
      return drain(false);
    },
    flush(final = true): string {
      const out = drain(final);
      if (final) {
        inImage = false;
        imagePadding = 0;
      }
      return out;
    },
  };
}

const pemBlockGlobal = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const highConfidenceBusinessOpaque = new RegExp(
  [highConfidenceApiCredential, jwt, webhook].map((pattern) => pattern.source).join("|"),
  "g",
);
const BUSINESS_TRIGGER_HEADS = [
  "eyj", "-----begin", "sk-", "sk-proj-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
  "akia", "asia", "aizasy", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "syn_", "syn_desktop_", "syn_cli_",
  "syn_mcp_", "syn_bot_", "syn_remote_", "syn_feishu_", "syn_legacy_", "sntry_", "sntrs_",
  "sntru_", "cog_", "new1_", "http://", "https://",
];
const ACTIVE_BUSINESS_CREDENTIAL_TAIL_RE =
  /(?:-----BEGIN[A-Z0-9 ]*(?:PRIVATE KEY)?-{0,5}|https?:\/\/[^\s"'`<>)\]]*|(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|AKIA|ASIA|AIzaSy|xox[baprs]-|syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_|sntr[ysu]_|(?:cog|new1)_|eyJ)[A-Za-z0-9_+./=-]*)$/;

const businessSecretPrefixRe =
  /-----BEGIN |sntr|syn_|github_pat_|AKIA|ASIA|AIzaSy|xox|sk-|gh[pousr]_|cog_|new1_|eyJ|open\.(?:feishu\.cn|larksuite\.com)/;
const businessSecretQuickRe = new RegExp(
  [pemHeader, highConfidenceApiCredential, jwt, webhook].map((pattern) => pattern.source).join("|"),
);

function hasBusinessSecretCandidate(
  text: string,
  secrets: readonly string[],
  testRe: RegExp | null,
): boolean {
  if (containsRegisteredSecret(text, secrets, testRe)) return true;
  return businessSecretPrefixRe.test(text) && businessSecretQuickRe.test(text);
}

function redactDiagnosticTextCore(
  text: string,
  secrets: readonly string[],
  testRe: RegExp | null,
  options?: RedactionOptions,
): string {
  if (!text) return text;
  const { masked, restore } = maskPresignedUrlsForScan(text);
  let pre = maskRegisteredValues(masked, secrets, testRe);
  if (options?.extraMask) pre = options.extraMask(pre);
  return scrubPresignedUrlsForDiagnostic(redactSecrets(restore(pre)));
}

/** Tier 1 diagnostic text sanitizer: masks explicit formats, registered secrets, and generic credential patterns while preserving error codes, model names, aliases, and trace IDs. */
export function redactDiagnosticText(text: string, options?: RedactionOptions): string {
  if (!text) return text;
  const { secrets, testRe } = resolveEffectiveSecretsWithMatcher(options);
  return redactDiagnosticTextCore(text, secrets, testRe, options);
}

function walkRedactedValue<T>(
  value: T,
  textFn: (text: string) => string,
  secrets: readonly string[],
  testRe: RegExp | null,
  options: RedactionOptions | undefined,
  diagnostic: boolean,
): T {
  const ancestors = new WeakSet<object>();
  function visit(item: unknown): unknown {
    if (typeof item === "string") return textFn(item);
    if (item === null || typeof item !== "object") return item;
    if (item instanceof URL) {
      const redactedHref = textFn(item.href);
      return redactedHref === item.href ? item : redactedHref;
    }
    if (Buffer.isBuffer(item)) {
      const text = item.toString("utf8");
      const redacted = textFn(text);
      return redacted === text ? item : Buffer.from(redacted, "utf8");
    }
    if (item instanceof Date || item instanceof RegExp || ArrayBuffer.isView(item)) return item;
    if (ancestors.has(item)) return "[Circular]";
    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        return item.map((arg, index) =>
          diagnostic && typeof item[index - 1] === "string" && sensitiveFlag.test(item[index - 1] as string)
            ? hidden
            : visit(arg),
        );
      }
      const keys = item instanceof Error
        ? new Set([...Object.keys(item), "name", "message", "stack", ...("cause" in item ? ["cause"] : [])])
        : Object.keys(item);
      return Object.fromEntries(
        Array.from(keys, (key) => {
          const masked = maskRegisteredValues(key, secrets, testRe);
          const safeKey = options?.extraMask ? options.extraMask(masked) : masked;
          return [safeKey, diagnostic && sensitiveObjectKey.test(key) ? hidden : visit(Reflect.get(item, key))];
        }),
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return visit(value) as T;
}

/** Tier 1 diagnostic structured value sanitizer. */
export function redactDiagnosticValue<T>(value: T, options?: RedactionOptions): T {
  const { secrets, testRe } = resolveEffectiveSecretsWithMatcher(options);
  return walkRedactedValue(value, (s) => redactDiagnosticTextCore(s, secrets, testRe, options), secrets, testRe, options, true);
}

/** Tier 1 diagnostic stateful stream sanitizer. */
export function createDiagnosticStreamSanitizer(options?: RedactionOptions) {
  return createPublicStreamSanitizer(options);
}

const SYN_INTERNAL_TOKEN_RE = /syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_[A-Za-z0-9_-]+/g;

/** Masks only registered secret-box values and internal syn_* tokens while keeping unregistered example literals verbatim. */
export function redactExactAndInternalTokens(text: string): string {
  if (!text) return text;
  const { secrets, testRe } = resolveEffectiveSecretsWithMatcher();
  return maskRegisteredValues(text, secrets, testRe).replace(SYN_INTERNAL_TOKEN_RE, hidden);
}

/** Recursively applies exact secret-box and internal syn_* token masking to plain objects/arrays/strings. */
export function redactExactValue<T>(value: T): T {
  if (typeof value === "string") return redactExactAndInternalTokens(value) as unknown as T;
  if (Array.isArray(value)) return value.map(redactExactValue) as unknown as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redactExactAndInternalTokens(k), redactExactValue(v)]),
    ) as T;
  }
  return value;
}

function redactBusinessTextCore(
  text: string,
  secrets: readonly string[],
  testRe: RegExp | null,
  options?: RedactionOptions,
): string {
  if (!text) return text;
  if (!options?.extraMask && !hasBusinessSecretCandidate(text, secrets, testRe)) return text;
  const { masked, restore } = maskPresignedUrlsForScan(text);
  let out = masked
    .replace(pemBlockGlobal, hidden)
    .replace(pemHeader, hidden)
    .replace(highConfidenceBusinessOpaque, hidden);
  out = maskRegisteredValues(out, secrets, testRe);
  if (options?.extraMask) out = options.extraMask(out);
  return restore(out);
}

/** Tier 2 business text sanitizer: preserves code structure, ordinary IDs, and presigned URLs while blocking high-confidence credentials and registered secret-box values. */
export function redactBusinessText(text: string, options?: RedactionOptions): string {
  if (!text) return text;
  const { secrets, testRe } = resolveEffectiveSecretsWithMatcher(options);
  return redactBusinessTextCore(text, secrets, testRe, options);
}

/** Tier 2 business structured value sanitizer. */
export function redactBusinessValue<T>(value: T, options?: RedactionOptions): T {
  const { secrets, testRe } = resolveEffectiveSecretsWithMatcher(options);
  return walkRedactedValue(value, (s) => redactBusinessTextCore(s, secrets, testRe, options), secrets, testRe, options, false);
}

/** Tier 2 business stateful cross-chunk stream sanitizer (prevents secrets or presigned URLs split across chunk boundaries from leaking or breaking). */
export function createBusinessStreamSanitizer(options?: RedactionOptions) {
  let buffer = "";
  let inPem = false;

  function longestHeldBusinessSuffix(text: string, secrets: readonly string[]): number {
    let held = 0;
    for (const val of secrets) {
      const max = Math.min(val.length - 1, text.length);
      for (let n = max; n > held; n--) {
        if (text.endsWith(val.slice(0, n))) {
          held = n;
          break;
        }
      }
    }
    const lower = text.toLowerCase();
    for (const head of BUSINESS_TRIGGER_HEADS) {
      const max = Math.min(head.length - 1, lower.length);
      for (let n = max; n > held; n--) {
        if (lower.endsWith(head.slice(0, n))) {
          held = n;
          break;
        }
      }
    }
    const activeMatch = ACTIVE_BUSINESS_CREDENTIAL_TAIL_RE.exec(text);
    if (activeMatch && activeMatch[0].length > held) {
      held = activeMatch[0].length;
    }
    return held;
  }

  function clampBeforeCompleteSecrets(limit: number, secrets: readonly string[]): number {
    let clamped = limit;
    let adjusted = true;
    while (adjusted && clamped > 0) {
      adjusted = false;
      for (const val of secrets) {
        let idx = buffer.lastIndexOf(val, clamped - 1);
        while (idx !== -1 && idx + val.length > clamped) {
          clamped = idx;
          adjusted = true;
          if (clamped === 0) break;
          idx = buffer.lastIndexOf(val, clamped - 1);
        }
        if (clamped === 0) break;
      }
    }
    return clamped;
  }

  function drain(finalFlush: boolean): string {
    const secrets = collectEffectiveSecrets(options);
    let out = "";
    for (;;) {
      if (inPem) {
        const endMatch = pemFooter.exec(buffer);
        if (endMatch) {
          buffer = buffer.slice(endMatch.index + endMatch[0].length);
          inPem = false;
          continue;
        }
        if (finalFlush) {
          buffer = "";
          inPem = false;
        } else if (buffer.length > 256) {
          buffer = buffer.slice(-128);
        }
        break;
      }

      const beginMatch = pemHeader.exec(buffer);
      if (beginMatch) {
        const prefix = buffer.slice(0, beginMatch.index);
        if (prefix) out += redactBusinessText(prefix, options);
        out += hidden;
        buffer = buffer.slice(beginMatch.index + beginMatch[0].length);
        inPem = true;
        continue;
      }

      if (finalFlush) {
        if (buffer) {
          out += redactBusinessText(buffer, options);
          buffer = "";
        }
        break;
      }

      const held = longestHeldBusinessSuffix(buffer, secrets);
      const emitLen = clampBeforeCompleteSecrets(buffer.length - held, secrets);
      if (emitLen > 0) {
        out += redactBusinessText(buffer.slice(0, emitLen), options);
        buffer = buffer.slice(emitLen);
        continue;
      }
      const lookbackKeep = Math.min(2048, Math.max(128, (secrets[0]?.length ?? 0) + 16));
      if (buffer.length > 4096) {
        const clampedOverflow = clampBeforeCompleteSecrets(buffer.length - lookbackKeep, secrets);
        const emit = clampedOverflow > 0 ? clampedOverflow : buffer.length - lookbackKeep;
        out += redactBusinessText(buffer.slice(0, emit), options);
        buffer = buffer.slice(emit);
      }
      break;
    }
    return out;
  }

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      buffer += chunk;
      return drain(false);
    },
    flush(): string {
      const out = drain(true);
      inPem = false;
      return out;
    },
  };
}

/** Tier 3 targeted transport wrapper: preserves payload verbatim for authorized recipient while providing a Tier 1 diagnostic copy. */
export function createTargetedPayload<T>(
  value: T,
  options?: RedactionOptions & { recipient?: string },
): TargetedPayload<T> {
  return {
    tier: "targeted",
    value,
    ...(options?.recipient !== undefined ? { recipient: options.recipient } : {}),
    unwrap: () => value,
    toDiagnosticCopy: () =>
      typeof value === "string"
        ? (redactDiagnosticText(value, options) as unknown as T)
        : redactDiagnosticValue(value, options),
  };
}

export interface RedactionExit {
  readonly kind: RedactionExitKind;
  diagnosticText(text: string): string;
  diagnosticValue<T>(value: T): T;
  diagnosticError(err: unknown): string;
  createDiagnosticStream(): ReturnType<typeof createPublicStreamSanitizer>;
  businessText(text: string): string;
  businessValue<T>(value: T): T;
  businessJson(value: unknown): string;
  createBusinessStream(): ReturnType<typeof createBusinessStreamSanitizer>;
  targeted<T>(value: T, recipient?: string): TargetedPayload<T>;
  sanitizeText(tier: RedactionTier, text: string): string;
  sanitizeValue<T>(tier: RedactionTier, value: T): T;
}

/** Unified 4-exit redaction adapter factory ("gateway" | "kernel" | "mcp-cli" | "renderer"). */
export function createRedactionExit(kind: RedactionExitKind, options?: RedactionOptions): RedactionExit {
  const diagnosticText = (text: string) => redactDiagnosticText(text, options);
  const diagnosticValue = <T>(value: T) => redactDiagnosticValue(value, options);
  const diagnosticError = (err: unknown) => {
    if (err instanceof Error) return diagnosticText(err.stack ?? err.message);
    return typeof err === "object" && err !== null
      ? JSON.stringify(diagnosticValue(err))
      : diagnosticText(String(err));
  };
  const businessText = (text: string) => redactBusinessText(text, options);
  const businessValue = <T>(value: T) => redactBusinessValue(value, options);
  const businessJson = (value: unknown) => {
    if (value === undefined) return "undefined";
    if (typeof value === "string") return JSON.stringify(businessText(value));
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    const { secrets, testRe } = resolveEffectiveSecretsWithMatcher(options);
    if (!options?.extraMask && !(value instanceof Error)) {
      try {
        let sawNestedError = false;
        const rawJson = JSON.stringify(value, (_k, v) => {
          if (v instanceof Error) sawNestedError = true;
          return v;
        });
        if (!sawNestedError && rawJson !== undefined && !hasBusinessSecretCandidate(rawJson, secrets, testRe)) {
          return rawJson;
        }
      } catch {
        // Circular refs or non-JSON values fall back to structured walk.
      }
    }
    return redactBusinessTextCore(JSON.stringify(businessValue(value)), secrets, testRe, options);
  };
  const targeted = <T>(value: T, recipient?: string) => createTargetedPayload(value, { ...options, recipient });
  return {
    kind, diagnosticText, diagnosticValue, diagnosticError, businessText, businessValue, businessJson, targeted,
    createDiagnosticStream: () => createDiagnosticStreamSanitizer(options),
    createBusinessStream: () => createBusinessStreamSanitizer(options),
    sanitizeText: (tier, text) => (tier === "targeted" ? text : tier === "business" ? businessText(text) : diagnosticText(text)),
    sanitizeValue: <T>(tier: RedactionTier, value: T): T =>
      tier === "targeted" ? value : tier === "business" ? businessValue(value) : diagnosticValue(value),
  };
}
