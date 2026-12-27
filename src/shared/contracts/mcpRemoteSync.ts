import { z } from "zod";
import { isSensitiveKey, redactSecrets } from "../redaction";
import { FORBIDDEN_OAUTH_QUERY_KEY_RE } from "../urlPolicy";

export const SyncedMcpRemoteServiceItemSchema = z.strictObject({
  serviceId: z.string().trim().regex(/^[a-z\d][\w.-]{0,100}$/i).refine((id) => !id.includes("__")),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(300).optional(),
  transport: z.enum(["http", "sse"]).optional(),
  url: z.string().trim().max(2048).optional(),
  enabled: z.boolean().optional(),
  updatedAt: z.string().datetime({ offset: true }),
  deleted: z.boolean().optional(),
  explicit: z.boolean().optional(),
});
export type SyncedMcpRemoteServiceItem = z.infer<typeof SyncedMcpRemoteServiceItemSchema>;

export const GatewayMcpTransportConflictSchema = z.object({
  localTransport: z.literal("stdio"),
  remoteTransport: z.enum(["http", "sse"]),
  remoteUrl: z.string().min(1),
  remoteEnabled: z.boolean(),
  updatedAt: z.string().min(1),
});
export type GatewayMcpTransportConflict = z.infer<typeof GatewayMcpTransportConflictSchema>;

export const McpLocalCatalogItemSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["disk", "library", "custom"]),
  transport: z.enum(["http", "sse", "stdio", "bridge", "custom"]),
  url: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean(),
});
export type McpLocalCatalogItem = z.infer<typeof McpLocalCatalogItemSchema>;

export const McpRemoteSyncMetaEntrySchema = z.object({
  updatedAt: z.string(),
  hash: z.string().optional(),
  deleted: z.boolean().optional(),
  explicit: z.boolean().optional(),
});
export type McpRemoteSyncMetaEntry = z.infer<typeof McpRemoteSyncMetaEntrySchema>;

export const McpRemoteSyncRecordSchema = z.object({
  version: z.literal(1).default(1),
  localCatalog: z.array(McpLocalCatalogItemSchema).max(500).default([]),
  conflicts: z.record(z.string(), GatewayMcpTransportConflictSchema).default({}),
  remoteMeta: z.record(z.string(), McpRemoteSyncMetaEntrySchema).default({}),
  updatedAt: z.string().optional(),
});
export type McpRemoteSyncRecord = z.infer<typeof McpRemoteSyncRecordSchema>;

const BLOCKED_METADATA_HOSTS = new Set(["169.254.169.254", "169.254.170.2", "metadata.google.internal", "metadata.goog", "fd00:ec2::254", "[fd00:ec2::254]", "100.100.100.200", "host.docker.internal"]);
const FORBIDDEN_HOST_RE = /(?:^|\.)(?:claude\.ai|anthropic\.com|chatgpt\.com)$|antigravity/i;
const FORBIDDEN_ID_RE = /(?:^|[^a-z0-9])(?:claude(?:[-_]?team|[-_]?code|[-_]?pro|[-_]?max|[-_]?auth|[-_]?oauth|[-_]?session)?|agy|antigravity|codex|cookie|cookies|browser[-_]?cookie|session[-_]?cookie|subscription|subscriptions|refresh[-_]?token[-_]?pool)(?:$|[^a-z0-9])|(?:claude|codex|cookie|antigravity|browser[_-]?cookie|refresh[_-]?token[_-]?pool|^agy)/i;
const FORBIDDEN_VALUE_RE = /(?:sk-ant-oat|sk-ant-sid|sessionKey\s*=|__Secure-next-auth|browser[_-]?cookie|refresh[_-]?token[_-]?pool|claude\.ai|chatgpt\.com\/backend-api)/i;

function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host === "::1" || host === "::") return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  const firstHextet = host.includes(":") ? parseInt(host.split(":")[0] || "0", 16) : NaN;
  if (Number.isFinite(firstHextet) && ((firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80)) {
    return true;
  }
  return false;
}

export function validateSyncableRemoteMcpUrl(rawUrl: string):
  | { ok: true; url: string; displayUrl: string; origin: string }
  | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "empty_url" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (url.username || url.password || url.hash) return { ok: false, reason: "userinfo_or_hash_forbidden" };
  const host = url.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(host)) return { ok: false, reason: "private_or_loopback_host" };
  if (FORBIDDEN_HOST_RE.test(host) || FORBIDDEN_ID_RE.test(trimmed) || FORBIDDEN_VALUE_RE.test(trimmed)) {
    return { ok: false, reason: "forbidden_host_or_value" };
  }
  for (const [key, val] of url.searchParams.entries()) {
    if (FORBIDDEN_OAUTH_QUERY_KEY_RE.test(key) || isSensitiveKey(key)) {
      return { ok: false, reason: "sensitive_query_key" };
    }
    let decoded = val;
    try {
      decoded = decodeURIComponent(val);
    } catch {
      decoded = val;
    }
    if (FORBIDDEN_VALUE_RE.test(decoded) || redactSecrets(decoded) !== decoded) {
      return { ok: false, reason: "sensitive_query_value" };
    }
  }
  let decodedFull = trimmed;
  try {
    decodedFull = decodeURIComponent(trimmed);
  } catch {
    decodedFull = trimmed;
  }
  if (FORBIDDEN_VALUE_RE.test(decodedFull) || redactSecrets(decodedFull) !== decodedFull) {
    return { ok: false, reason: "sensitive_url_content" };
  }
  const cleanPath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return {
    ok: true,
    url: `${url.origin}${cleanPath}${url.search}`,
    displayUrl: `${url.origin}${cleanPath || "/"}`,
    origin: url.origin,
  };
}
