import { isSensitiveKey, redactSecrets } from "./redaction";
import { DEFAULT_SENTRY_ENVIRONMENT, SENTRY_RELEASE_VERSION } from "./appVersion";
import { UxSensorEventSchema } from "./uxSensorSchema";

import { decodePercentRuns, stripUserPath } from "./pathPrivacy";
export { stripUserPath } from "./pathPrivacy";

export const SENTRY_RELEASE = SENTRY_RELEASE_VERSION;
export const SENTRY_ENVIRONMENT = DEFAULT_SENTRY_ENVIRONMENT;
export const SENTRY_TRACES_SAMPLE_RATE = 0.2;
export const SENTRY_TRACE_PROPAGATION_TARGETS: readonly never[] = Object.freeze([]);

export function clampTracesSampleRate(rate = SENTRY_TRACES_SAMPLE_RATE) {
  return Number.isNaN(rate) ? 0 : Math.min(SENTRY_TRACES_SAMPLE_RATE, Math.max(0, rate));
}

function originPath(raw: string) {
  try {
    const url = new URL(raw);
    const origin = url.origin === "null" ? url.protocol + "//" + url.host : url.origin;
    return origin + url.pathname;
  } catch {
    return raw.split(/[?#]/, 1)[0];
  }
}

export function sanitizeTelemetryText(raw: string) {
  const text = decodePercentRuns(raw)
    .replace(/\\\\\?\\(?=[a-z]:)/gi, "")
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s"'<>)]*/gi, originPath)
    .replace(/\?[^\s"')<>]*/g, "")
    .replace(/#[^\s"')<>]*/g, "")
    .replace(/(?<!\w)[A-Za-z_][\w.\-[\]]{0,63}=[^\s&#"'<>]*(?:&[A-Za-z_][\w.\-[\]]{0,63}=[^\s&#"'<>]*)*/g, "[param]");
  return stripUserPath(redactSecrets(text));
}

export function sanitizeUrlOriginPath(raw: string) {
  return sanitizeTelemetryText(originPath(decodePercentRuns(raw)));
}

const UX_SENSOR_UI_KINDS = new Set([
  "click_anchor",
  "sync",
  "rage_click",
  "dead_click",
  "truncation",
  "friction_mark",
]);
const UX_SENSOR_TS_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Fields = Record<string, unknown>;
function object(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUxSensorEnvelopeObject(value: Fields): boolean {
  if (UxSensorEventSchema.safeParse(value).success) return true;
  if (typeof value.ts_iso !== "string" || !UX_SENSOR_TS_ISO_RE.test(value.ts_iso)) return false;
  if (typeof value.kind !== "string") return false;
  if (value.kind === "acp_history_replay") return true;
  return UX_SENSOR_UI_KINDS.has(value.kind) && object(value.viewport);
}

function containsUxSensorEnvelopeJson(text: string): boolean {
  if (!text.includes('"ts_iso"') || !text.includes('"kind"')) return false;
  // Scan balanced JSON object slices first so exact ux-sensor envelopes match reliably.
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const slice = text.slice(i, j + 1);
          if (slice.includes('"ts_iso"') && slice.includes('"kind"')) {
            try {
              const parsed = JSON.parse(slice);
              if (object(parsed) && isUxSensorEnvelopeObject(parsed)) return true;
            } catch {
              /* fall through to truncated envelope check */
            }
          }
          break;
        }
      }
    }
  }
  // Fallback for truncated JSON sensor rows embedded in an error message: require ts_iso + sensor kind + viewport (for UI events).
  return (
    /"ts_iso"\s*:\s*"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/.test(text) &&
    (/"kind"\s*:\s*"acp_history_replay"/.test(text) ||
      (/"kind"\s*:\s*"(?:click_anchor|sync|rage_click|dead_click|truncation|friction_mark)"/.test(text) &&
        /"viewport"\s*:\s*\{/.test(text)))
  );
}

export function isForbiddenTelemetryPayload(text: string) {
  return (
    /click_anchor|ux-friction|\b(?:rage_click|dead_click|ux_friction|telemetry-config)\b/i.test(text) ||
    containsUxSensorEnvelopeJson(text)
  );
}

function forbidden(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === "string") return isForbiddenTelemetryPayload(value);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (object(value) && isUxSensorEnvelopeObject(value)) return true;
  return Object.entries(value).some(([key, item]) => isForbiddenTelemetryPayload(key) || forbidden(item, seen));
}

function clean(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return sanitizeTelemetryText(value);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => clean(item, seen));
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/(^|[._])(query(_?string)?|querystring|search|fragment|hash)$/i.test(key))
      .map(([key, item]) => [sanitizeTelemetryText(key), isSensitiveKey(key) ? "[REDACTED]" : clean(item, seen)]));
  } finally {
    seen.delete(value);
  }
}

export function sanitizeBreadcrumb<T>(breadcrumb: T): T | null {
  if (!object(breadcrumb) || forbidden(breadcrumb)) return null;
  const { category, type, data } = breadcrumb;
  if (category === "console" || category === "ui.click" || type === "ui") return null;
  if (category === "fetch" || category === "xhr" || category === "http") {
    const safeData: Fields = {};
    if (object(data)) {
      if (typeof data.url === "string") safeData.url = sanitizeUrlOriginPath(data.url);
      if (typeof data.method === "string" && /^[A-Z]{1,10}$/.test(data.method)) safeData.method = data.method;
      if (Number.isInteger(data.status_code)) safeData.status_code = data.status_code;
    }
    const result: Fields = { category, data: safeData };
    if (type === "http" || type === "default") result.type = type;
    if (typeof breadcrumb.level === "string" && /^(fatal|error|warning|info|debug|log)$/.test(breadcrumb.level)) result.level = breadcrumb.level;
    if (Number.isFinite(breadcrumb.timestamp)) result.timestamp = breadcrumb.timestamp;
    return result as T;
  }
  return clean(breadcrumb) as T;
}

export function sanitizeSentryEvent<T>(event: T): T | null {
  if (!object(event)) return null;
  const { breadcrumbs, user: _user, request, ...rest } = event;
  if (forbidden(rest) || forbidden(request)) return null;
  const safe = clean(rest) as Fields;
  if (object(request)) {
    const { query_string, headers, cookies, data, url, ...other } = request;
    safe.request = { ...clean(other) as Fields, ...(typeof url === "string" ? { url: sanitizeUrlOriginPath(url) } : {}) };
  }
  if (Array.isArray(breadcrumbs)) safe.breadcrumbs = breadcrumbs.map(sanitizeBreadcrumb).filter(item => item !== null);
  return safe as T;
}

export function sanitizeSentryTransaction<T>(tx: T): T | null {
  return sanitizeSentryEvent(tx);
}

export function parseSentryDsn(dsn: string) {
  if (!/^(https?):\/\/(\w+)(?::\w*)?@([\w.-]+)(?::(\d+))?\/(?:[\w.~-]+\/)*(\d+)$/.test(dsn)) return null;
  try {
    const url = new URL(dsn);
    const parts = url.pathname.split("/");
    const projectId = parts.pop()!;
    return { publicKey: url.username, projectId, endpoint: url.origin + parts.join("/") + "/api/" + projectId + "/envelope/" };
  } catch {
    return null;
  }
}
