import { maskApiKeyHint } from "../infra/gateway/apiKeyBundleHelpers";
import { isRow } from "../infra/gateway/storage";
import { isSensitiveKey, redactSecrets } from "../shared/redaction";
import { maskAccountSecrets } from "./accountVault";

const MAX_SSE_FRAME_HOLD_CHARS = 64 * 1024;
const MAX_JSON_BUFFER_CHARS = 1024 * 1024;
const STREAM_EMIT_THRESHOLD_CHARS = 4096;
const MIN_STREAM_TAIL_HOLD_CHARS = 512;
const MAX_SENSITIVE_FIELD_HOLD_CHARS = 8192;

const HIGH_CONFIDENCE_CREDENTIAL_RE =
  /sntr[ysu]_[A-Za-z0-9_=-]{20,}|syn_(?:desktop|cli|mcp|bot|remote|feishu|legacy)_[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]{20,}|(?<![A-Za-z0-9+/])AKIA[0-9A-Z]{16}(?![A-Za-z0-9+/])|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9+/])(?:cog|new1)_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]{20,}|(?:https?:\/\/)?open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,}/g;
const BEARER_OR_BASIC_RE = /(\b(?:Bearer|Basic)[ \t]+)[^\s"'`,;\\}]+/gi;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_CREDENTIAL_RE = /(\b(?:https?|wss?|socks5h?):\/\/)[^\s/?#"']+@/gi;
const RAW_HEADER_CREDENTIAL_RE =
  /(\b(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie|X-API-Key|API-Key)\s*[:=]\s*)(?!["'{[])([^\s"'`,;\\}]+)/gi;
const JSON_FIELD_START_RE = /"((?:\\.|[^"\\]){1,128})"(\s*:\s*")/g;

export interface ApiKeyStreamRedactionGate {
  push(chunk: Uint8Array): Uint8Array[];
  finish(): Uint8Array[];
}

function isSensitiveCredentialFieldKey(key: string): boolean {
  const clean = key.trim();
  if (!clean) return false;
  return (
    isSensitiveKey(clean) ||
    /^(?:x[_-])?(?:api[_-]?key|auth(?:[_-][a-z0-9_-]+)?|access[_-]?token|refresh[_-]?token|secret(?:[_-][a-z0-9_-]+)?|session(?:[_-](?:id|token|key))?)$/i.test(
      clean,
    ) ||
    /(?:^|[_-])(?:api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?token|bearer[_-]?token|session[_-]?token)$/i.test(
      clean,
    )
  );
}

function normalizeExtraSecrets(apiKey?: string, extraSecrets?: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length < 4 || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  push(apiKey);
  for (const s of extraSecrets ?? []) push(s);
  out.sort((a, b) => b.length - a.length);
  return out;
}

function replaceExplicitSecretValue(text: string, secret: string): string {
  if (!secret || secret.length < 4 || !text) return text;
  const hint = maskApiKeyHint(secret);
  let out = text.split(secret).join(hint);
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped && jsonEscaped !== secret && out.includes(jsonEscaped)) {
    out = out.split(jsonEscaped).join(hint);
  }
  const urlEncoded = encodeURIComponent(secret);
  if (urlEncoded && urlEncoded !== secret && out.includes(urlEncoded)) {
    out = out.split(urlEncoded).join(hint);
  }
  return out;
}

function replaceExplicitSecrets(text: string, secrets: readonly string[]): string {
  if (!text || !secrets.length) return text;
  let out = text;
  for (const secret of secrets) {
    out = replaceExplicitSecretValue(out, secret);
  }
  return out;
}

function findClosingJsonQuote(text: string, valueStart: number): number {
  for (let i = valueStart; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"') return i;
  }
  return -1;
}

/**
 * Linear O(N) JSON sensitive string-field redactor that NEVER touches non-sensitive fields
 * (such as `"content"`, `"b64_json"`, `"image_url"`, or `data:image/...;base64,...` payloads).
 */
function redactSensitiveJsonStringFieldsLinear(text: string): string {
  if (!text || !text.includes('"')) return text;
  JSON_FIELD_START_RE.lastIndex = 0;
  let out = "";
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_FIELD_START_RE.exec(text)) !== null) {
    const rawKey = match[1];
    if (!isSensitiveCredentialFieldKey(rawKey)) continue;
    const valueStart = match.index + match[0].length;
    const closeIdx = findClosingJsonQuote(text, valueStart);
    if (closeIdx < 0) continue;
    const rawVal = text.slice(valueStart, closeIdx);
    if (!rawVal.trim() || rawVal === "[REDACTED]") {
      JSON_FIELD_START_RE.lastIndex = closeIdx + 1;
      continue;
    }
    out += text.slice(pos, valueStart) + "[REDACTED]";
    pos = closeIdx;
    JSON_FIELD_START_RE.lastIndex = closeIdx + 1;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

/**
 * Pure-credential redaction for business response payloads (oversize SSE/JSON streams).
 * Strictly preserves `data:image/...;base64,...` and raw base64 image payloads while scrubbing
 * explicit API keys, account secrets, Bearer/Basic tokens, high-confidence key prefixes,
 * PEM private keys, URL credentials, and JSON sensitive credential fields.
 */
function sanitizeCredentialsPreservingImages(text: string, secrets: readonly string[]): string {
  if (!text) return "";
  let out = redactSensitiveJsonStringFieldsLinear(text);
  out = replaceExplicitSecrets(out, secrets);
  out = maskAccountSecrets(out);
  out = out
    .replace(PEM_BLOCK_RE, "[REDACTED]")
    .replace(PEM_HEADER_RE, "[REDACTED]")
    .replace(BEARER_OR_BASIC_RE, "$1[REDACTED]")
    .replace(URL_CREDENTIAL_RE, "$1[REDACTED]@")
    .replace(RAW_HEADER_CREDENTIAL_RE, "$1[REDACTED]")
    .replace(HIGH_CONFIDENCE_CREDENTIAL_RE, "[REDACTED]");
  return replaceExplicitSecrets(out, secrets);
}

interface StreamingCredentialSanitizer {
  push(chunk: string): string;
  flush(): string;
}

/**
 * Bounded sliding-window stream sanitizer for oversize (>64 KiB SSE / >1 MiB JSON) business streams.
 * - Never strips `data:image/...;base64,...` or raw base64 image blobs.
 * - Holds trailing partial secrets and sensitive JSON `"key": "value"` fields across chunk boundaries
 *   so secrets or sensitive fields appearing in the second half of an oversize frame never leak.
 */
function createCredentialOnlyStreamSanitizer(secrets: readonly string[]): StreamingCredentialSanitizer {
  const maxSecretLen = secrets.reduce((max, s) => {
    const jsonLen = JSON.stringify(s).length - 2;
    const urlLen = encodeURIComponent(s).length;
    return Math.max(max, s.length, jsonLen, urlLen);
  }, 0);
  const baseHold = Math.max(MIN_STREAM_TAIL_HOLD_CHARS, maxSecretLen + 64);

  let buf = "";
  let inLongSensitiveJsonVal = false;
  let escapeNext = false;

  const drain = (finalFlush: boolean): string => {
    let out = "";
    for (;;) {
      if (inLongSensitiveJsonVal) {
        let closeIdx = -1;
        for (let i = 0; i < buf.length; i++) {
          if (escapeNext) {
            escapeNext = false;
            continue;
          }
          const ch = buf[i];
          if (ch === "\\") {
            escapeNext = true;
            continue;
          }
          if (ch === '"') {
            closeIdx = i;
            break;
          }
        }
        if (closeIdx >= 0) {
          out += '"';
          buf = buf.slice(closeIdx + 1);
          inLongSensitiveJsonVal = false;
          escapeNext = false;
          continue;
        }
        buf = "";
        if (finalFlush) {
          inLongSensitiveJsonVal = false;
          escapeNext = false;
        }
        break;
      }

      if (finalFlush) {
        if (buf) {
          out += sanitizeCredentialsPreservingImages(buf, secrets);
          buf = "";
        }
        break;
      }

      if (buf.length <= Math.max(STREAM_EMIT_THRESHOLD_CHARS, baseHold + 128)) {
        break;
      }

      let emitEnd = Math.max(0, buf.length - baseHold);
      const scanStart = Math.max(0, emitEnd - MAX_SENSITIVE_FIELD_HOLD_CHARS);
      JSON_FIELD_START_RE.lastIndex = scanStart;
      let match: RegExpExecArray | null;
      let enteredLongVal = false;

      while ((match = JSON_FIELD_START_RE.exec(buf)) !== null) {
        if (match.index >= buf.length) break;
        const rawKey = match[1];
        if (!isSensitiveCredentialFieldKey(rawKey)) continue;
        const valueStart = match.index + match[0].length;
        const closeIdx = findClosingJsonQuote(buf, valueStart);
        if (closeIdx >= 0) {
          if (match.index < emitEnd && closeIdx + 1 > emitEnd) {
            emitEnd = match.index;
          }
          JSON_FIELD_START_RE.lastIndex = closeIdx + 1;
          continue;
        }
        // Unclosed sensitive JSON string value at the end of `buf`
        if (buf.length - match.index <= MAX_SENSITIVE_FIELD_HOLD_CHARS) {
          emitEnd = Math.min(emitEnd, match.index);
        } else {
          out += sanitizeCredentialsPreservingImages(buf.slice(0, valueStart), secrets) + "[REDACTED]";
          buf = buf.slice(valueStart);
          inLongSensitiveJsonVal = true;
          escapeNext = false;
          enteredLongVal = true;
        }
        break;
      }
      if (enteredLongVal) continue;

      // Avoid cutting inside an open PEM block near the tail
      const pemIdx = buf.lastIndexOf("-----BEGIN ");
      if (pemIdx >= 0 && pemIdx < emitEnd && !buf.includes("-----END ", pemIdx)) {
        if (buf.length - pemIdx <= MAX_SENSITIVE_FIELD_HOLD_CHARS) {
          emitEnd = Math.min(emitEnd, pemIdx);
        }
      }

      // Avoid cutting mid-token when a nearby delimiter exists (does not stall on long contiguous base64)
      if (
        emitEnd > 0 &&
        emitEnd < buf.length &&
        /[A-Za-z0-9_.:/+=-]/.test(buf[emitEnd - 1]) &&
        /[A-Za-z0-9_.:/+=-]/.test(buf[emitEnd])
      ) {
        const searchFloor = Math.max(0, emitEnd - 128);
        for (let i = emitEnd - 1; i >= searchFloor; i--) {
          if (!/[A-Za-z0-9_.:/+=-]/.test(buf[i])) {
            emitEnd = i + 1;
            break;
          }
        }
      }

      if (emitEnd <= 0) break;
      out += sanitizeCredentialsPreservingImages(buf.slice(0, emitEnd), secrets);
      buf = buf.slice(emitEnd);
    }
    return out;
  };

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      buf += chunk;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
  };
}

/**
 * Full-length redaction for upstream error payloads (never truncates to 480 chars, preserving
 * JSON/SSE framing while scrubbing explicit API keys, account secrets, Bearer tokens, and cookies).
 */
export function redactUpstreamErrorText(
  text: string,
  apiKey?: string,
  extraSecrets?: readonly string[],
): string {
  if (!text) return "";
  const secrets = normalizeExtraSecrets(apiKey, extraSecrets);
  const keyMasked = replaceExplicitSecrets(text, secrets);
  const redacted = redactSecrets(maskAccountSecrets(keyMasked));
  return replaceExplicitSecrets(redacted, secrets);
}

function redactJsonErrorValue(
  value: unknown,
  apiKey?: string,
  extraSecrets?: readonly string[],
): unknown {
  if (typeof value === "string") return redactUpstreamErrorText(value, apiKey, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => redactJsonErrorValue(item, apiKey, extraSecrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactUpstreamErrorText(k, apiKey, extraSecrets);
      if (
        (isSensitiveCredentialFieldKey(k) || isSensitiveCredentialFieldKey(safeKey)) &&
        typeof v === "string" &&
        v.trim().length > 0
      ) {
        out[safeKey] = "[REDACTED]";
      } else {
        out[safeKey] = redactJsonErrorValue(v, apiKey, extraSecrets);
      }
    }
    return out;
  }
  return value;
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (err) {
    // Non-JSON or truncated upstream error payloads fall back to raw text redaction.
    if (err instanceof SyntaxError) return { ok: false };
    return { ok: false };
  }
}

export function isUpstreamErrorPayload(parsed: unknown, eventName = ""): boolean {
  const ev = eventName.trim().toLowerCase();
  if (ev === "error" || ev === "response.failed") return true;
  if (!isRow(parsed)) return false;
  const type = typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : "";
  if (type === "error" || type === "response.failed") return true;
  if (parsed.status === "failed") return true;
  if (isRow(parsed.error)) return true;
  if (typeof parsed.error === "string" && parsed.error.trim().length > 0) return true;
  if (isRow(parsed.response) && (parsed.response.status === "failed" || isRow(parsed.response.error))) {
    return true;
  }
  if (Array.isArray(parsed.choices) && parsed.choices.some((c) => isRow(c) && c.finish_reason === "error")) {
    return true;
  }
  if (ev === "response.incomplete" || type === "response.incomplete" || parsed.status === "incomplete") {
    const incReason =
      (isRow(parsed.response) && isRow(parsed.response.incomplete_details)
        ? parsed.response.incomplete_details.reason
        : undefined) ??
      (isRow(parsed.incomplete_details) ? parsed.incomplete_details.reason : undefined);
    if (!(typeof incReason === "string" && /^(?:max_output_tokens|max_tokens)$/i.test(incReason.trim()))) {
      return true;
    }
  }
  return false;
}

function sanitizeJsonStringIfError(
  raw: string,
  apiKey?: string,
  extraSecrets?: readonly string[],
): string {
  const parsed = tryParseJson(raw);
  if (parsed.ok) {
    return JSON.stringify(redactJsonErrorValue(parsed.value, apiKey, extraSecrets));
  }
  if (/data:image\//i.test(raw)) {
    return sanitizeCredentialsPreservingImages(raw, normalizeExtraSecrets(apiKey, extraSecrets));
  }
  return redactUpstreamErrorText(raw, apiKey, extraSecrets);
}

interface ParsedSseFrame {
  eventName: string;
  dataLines: string[];
  hasDataLines: boolean;
  lineEnding: "\r\n" | "\n";
  trailingBlankLine: boolean;
  nonDataPrefixLines: string[];
}

function parseRawSseFrame(rawFrame: string): ParsedSseFrame {
  const lineEnding: "\r\n" | "\n" = rawFrame.includes("\r\n") ? "\r\n" : "\n";
  const trailingBlankLine = /\r?\n\r?\n$/.test(rawFrame);
  const body = trailingBlankLine ? rawFrame.replace(/\r?\n\r?\n$/, "") : rawFrame.replace(/\r?\n$/, "");
  const lines = body ? body.split(/\r?\n/) : [];
  let eventName = "";
  const dataLines: string[] = [];
  const nonDataPrefixLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      nonDataPrefixLines.push(line);
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    } else if (line.length > 0) {
      nonDataPrefixLines.push(line);
    }
  }
  return {
    eventName,
    dataLines,
    hasDataLines: dataLines.length > 0,
    lineEnding,
    trailingBlankLine,
    nonDataPrefixLines,
  };
}

function sanitizeSseFrame(
  rawFrame: string,
  apiKey?: string,
  extraSecrets?: readonly string[],
): string {
  const parsed = parseRawSseFrame(rawFrame);
  const eol = parsed.lineEnding;
  const suffix = parsed.trailingBlankLine ? `${eol}${eol}` : rawFrame.endsWith("\n") ? eol : "";
  if (!parsed.hasDataLines) {
    const trimmed = rawFrame.trim();
    const jsonAttempt = tryParseJson(trimmed);
    if (jsonAttempt.ok) {
      return `${JSON.stringify(redactJsonErrorValue(jsonAttempt.value, apiKey, extraSecrets))}${suffix}`;
    }
    return redactUpstreamErrorText(rawFrame, apiKey, extraSecrets);
  }
  const safePrefix = parsed.nonDataPrefixLines.map((line) =>
    line.startsWith("event:") ? line : redactUpstreamErrorText(line, apiKey, extraSecrets),
  );
  const joinedData = parsed.dataLines.join("\n");
  const safeData = sanitizeJsonStringIfError(joinedData, apiKey, extraSecrets);
  const dataOutputLines = safeData.split("\n").map((line) => `data: ${line}`);
  return `${[...safePrefix, ...dataOutputLines].join(eol)}${suffix}`;
}

function processCompleteSseFrame(
  rawFrame: string,
  secrets: readonly string[],
  apiKey?: string,
  extraSecrets?: readonly string[],
  isTruncatedEof = false,
): string {
  if (!rawFrame) return "";
  const frame = parseRawSseFrame(rawFrame);
  const evLower = frame.eventName.toLowerCase();

  if (evLower === "error" || evLower === "response.failed") {
    return sanitizeSseFrame(rawFrame, apiKey, extraSecrets);
  }

  if (frame.hasDataLines) {
    const dataText = frame.dataLines.join("\n").trim();
    if (!dataText || dataText === "[DONE]") {
      return replaceExplicitSecrets(rawFrame, secrets);
    }
    const parsedJson = tryParseJson(dataText);
    if (parsedJson.ok) {
      if (isUpstreamErrorPayload(parsedJson.value, frame.eventName)) {
        return sanitizeSseFrame(rawFrame, apiKey, extraSecrets);
      }
      return replaceExplicitSecrets(rawFrame, secrets);
    }
    if (isTruncatedEof || /error|failed|invalid|unauthorized|bearer|sk-/i.test(dataText)) {
      return sanitizeSseFrame(rawFrame, apiKey, extraSecrets);
    }
    return replaceExplicitSecrets(rawFrame, secrets);
  }

  // Raw non-SSE payload sent over text/event-stream (e.g. HTTP 200 raw JSON error)
  const trimmedRaw = rawFrame.trim();
  if (!trimmedRaw) return rawFrame;
  const rawJson = tryParseJson(trimmedRaw);
  if (rawJson.ok) {
    if (isUpstreamErrorPayload(rawJson.value)) {
      return sanitizeSseFrame(rawFrame, apiKey, extraSecrets);
    }
    return replaceExplicitSecrets(rawFrame, secrets);
  }
  if (isTruncatedEof || /error|failed|invalid|unauthorized|bearer|sk-/i.test(trimmedRaw)) {
    return /data:image\//i.test(rawFrame)
      ? sanitizeCredentialsPreservingImages(rawFrame, secrets)
      : redactUpstreamErrorText(rawFrame, apiKey, extraSecrets);
  }
  return replaceExplicitSecrets(rawFrame, secrets);
}

/**
 * Pre-write redaction gate for HTTP 200 upstream responses.
 * - SSE streams: passes normal incremental delta frames through immediately on frame completion
 *   (zero whole-response buffering), while holding incomplete frames across chunk boundaries so
 *   SSE error frames (including split API keys and error object property keys) are fully redacted.
 * - Oversize frames (>64 KiB SSE / >1 MiB JSON): switches to a bounded, pure-credential
 *   sliding-window sanitizer that scrubs explicit keys, credential patterns, and sensitive JSON
 *   fields anywhere in the frame WITHOUT ever stripping `data:image/...;base64,...` image payloads.
 */
export function createApiKeyStreamRedactionGate(opts: {
  isSse: boolean;
  apiKey?: string;
  extraSecrets?: readonly string[];
}): ApiKeyStreamRedactionGate {
  const { isSse, apiKey, extraSecrets } = opts;
  const secrets = normalizeExtraSecrets(apiKey, extraSecrets);
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();

  const encodeNonEmpty = (text: string, out: Uint8Array[]) => {
    if (text.length > 0) out.push(encoder.encode(maskAccountSecrets(text)));
  };

  if (!isSse) {
    let jsonBuf = "";
    let streamingSanitizer: StreamingCredentialSanitizer | null = null;

    return {
      push(chunk: Uint8Array): Uint8Array[] {
        const text = decoder.decode(chunk, { stream: true });
        if (!text) return [];
        const out: Uint8Array[] = [];
        if (streamingSanitizer) {
          encodeNonEmpty(streamingSanitizer.push(text), out);
          return out;
        }
        if (jsonBuf.length + text.length > MAX_JSON_BUFFER_CHARS) {
          streamingSanitizer = createCredentialOnlyStreamSanitizer(secrets);
          encodeNonEmpty(streamingSanitizer.push(jsonBuf + text), out);
          jsonBuf = "";
          return out;
        }
        jsonBuf += text;
        return out;
      },
      finish(): Uint8Array[] {
        const tail = decoder.decode();
        const out: Uint8Array[] = [];
        if (streamingSanitizer) {
          if (tail) encodeNonEmpty(streamingSanitizer.push(tail), out);
          encodeNonEmpty(streamingSanitizer.flush(), out);
          return out;
        }
        const full = jsonBuf + tail;
        jsonBuf = "";
        if (!full) return out;
        const parsed = tryParseJson(full);
        if (parsed.ok) {
          if (isUpstreamErrorPayload(parsed.value)) {
            encodeNonEmpty(JSON.stringify(redactJsonErrorValue(parsed.value, apiKey, extraSecrets)), out);
            return out;
          }
          encodeNonEmpty(replaceExplicitSecrets(full, secrets), out);
          return out;
        }
        encodeNonEmpty(
          /data:image\//i.test(full)
            ? sanitizeCredentialsPreservingImages(full, secrets)
            : redactUpstreamErrorText(full, apiKey, extraSecrets),
          out,
        );
        return out;
      },
    };
  }

  // SSE streaming mode
  let lineBuf = "";
  let frameBuf = "";
  let oversizeSanitizer: StreamingCredentialSanitizer | null = null;

  const startOversizeSanitizer = (seed: string, out: Uint8Array[]) => {
    oversizeSanitizer = createCredentialOnlyStreamSanitizer(secrets);
    encodeNonEmpty(oversizeSanitizer.push(seed), out);
  };

  const feedSseText = (text: string, out: Uint8Array[]) => {
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      const fullLineWithNl = lineBuf + text.slice(start, nl + 1);
      lineBuf = "";
      start = nl + 1;

      const isBlankLine = fullLineWithNl === "\n" || fullLineWithNl === "\r\n";
      if (oversizeSanitizer) {
        encodeNonEmpty(oversizeSanitizer.push(fullLineWithNl), out);
        if (isBlankLine) {
          encodeNonEmpty(oversizeSanitizer.flush(), out);
          oversizeSanitizer = null;
        }
        continue;
      }

      frameBuf += fullLineWithNl;
      if (isBlankLine) {
        encodeNonEmpty(processCompleteSseFrame(frameBuf, secrets, apiKey, extraSecrets, false), out);
        frameBuf = "";
      } else if (frameBuf.length > MAX_SSE_FRAME_HOLD_CHARS) {
        const seed = frameBuf;
        frameBuf = "";
        startOversizeSanitizer(seed, out);
      }
    }

    const rem = text.slice(start);
    if (!rem) return;
    if (oversizeSanitizer) {
      encodeNonEmpty(oversizeSanitizer.push(rem), out);
      return;
    }
    lineBuf += rem;
    if (frameBuf.length + lineBuf.length > MAX_SSE_FRAME_HOLD_CHARS) {
      const seed = frameBuf + lineBuf;
      frameBuf = "";
      lineBuf = "";
      startOversizeSanitizer(seed, out);
    }
  };

  return {
    push(chunk: Uint8Array): Uint8Array[] {
      const text = decoder.decode(chunk, { stream: true });
      if (!text) return [];
      const out: Uint8Array[] = [];
      feedSseText(text, out);
      return out;
    },
    finish(): Uint8Array[] {
      const tail = decoder.decode();
      const out: Uint8Array[] = [];
      if (tail) feedSseText(tail, out);
      if (oversizeSanitizer) {
        encodeNonEmpty(oversizeSanitizer.flush(), out);
        oversizeSanitizer = null;
      }
      const leftover = frameBuf + lineBuf;
      frameBuf = "";
      lineBuf = "";
      if (leftover) {
        encodeNonEmpty(processCompleteSseFrame(leftover, secrets, apiKey, extraSecrets, true), out);
      }
      return out;
    },
  };
}
