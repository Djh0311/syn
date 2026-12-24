import { parseInboxDeepLink, parseRoomDeepLink } from "../shared/evolutionProtocol";
import type { HttpProxyResponse, MachineNodeConfig } from "../shared/protocol";

const BLOCKED_PROBE_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "0.0.0.0",
  "::",
  "[::]",
]);

function isUnsafeProbeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_PROBE_HOSTS.has(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (/^::ffff:169\.254\./i.test(host) || /^::ffff:a9fe:/i.test(host)) return true;
  return false;
}

/**
 * Validate incoming `syn://` deep links before forwarding to renderer.
 * Supports `syn://inbox[?...]` (including `itemId`) and `syn://rooms/<roomId>[?round=...]`.
 */
export function sanitizeSynDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return undefined;
  if (!/^syn:\/\/\/?/i.test(trimmed)) return undefined;
  if (/^syn:\/\/\/?inbox\b/i.test(trimmed)) {
    return parseInboxDeepLink(trimmed).isInbox ? trimmed : undefined;
  }
  if (/^syn:\/\/\/?rooms\//i.test(trimmed)) {
    return parseRoomDeepLink(trimmed) ? trimmed : undefined;
  }
  return undefined;
}

/** Collect origins from node `baseUrl` and `alternateUrls` entries. */
export function collectNodeOrigins(nodes: readonly Pick<MachineNodeConfig, "baseUrl" | "alternateUrls">[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    for (const rawUrl of [node.baseUrl, ...(node.alternateUrls ?? [])]) {
      if (!URL.canParse(rawUrl)) continue;
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        out.push(parsed.origin);
      }
    }
  }
  return out;
}

/** Check whether a proxy target URL origin is strictly permitted (local origin or configured node origin). */
export function isAllowedProxyOrigin(
  url: URL,
  localOrigin: string,
  configuredOrigins: ReadonlySet<string>,
): boolean {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  if (url.origin === localOrigin) return true;
  return configuredOrigins.has(url.origin);
}

export interface ProxyOriginAccessResult {
  allowed: boolean;
  initialized: boolean;
  configuredOrigins: Set<string>;
}

/**
 * Enforce strict origin allowlist for the general `syn:http` proxy.
 * - Strictly allows only `localOrigin` or origins in `configuredOrigins` (no pairing-probe bypass).
 * - Only reads `loadCachedOrigins()` once on cold start when `!initialized`.
 * - Once initialized, stale disk cache is NEVER re-read to overwrite the runtime allowlist.
 */
export async function resolveProxyOriginAccess(params: {
  url: URL;
  localOrigin: string;
  configuredOrigins: ReadonlySet<string>;
  initialized: boolean;
  loadCachedOrigins: () => Promise<readonly string[]>;
}): Promise<ProxyOriginAccessResult> {
  const { url, localOrigin, loadCachedOrigins } = params;
  if (isAllowedProxyOrigin(url, localOrigin, params.configuredOrigins)) {
    return { allowed: true, initialized: params.initialized, configuredOrigins: new Set(params.configuredOrigins) };
  }
  if (params.initialized) {
    return { allowed: false, initialized: true, configuredOrigins: new Set(params.configuredOrigins) };
  }
  const cachedOrigins = new Set(await loadCachedOrigins());
  return {
    allowed: isAllowedProxyOrigin(url, localOrigin, cachedOrigins),
    initialized: true,
    configuredOrigins: cachedOrigins,
  };
}

/** Allow read-only pairing connectivity probes (GET /api/health, GET /api/snapshot) to valid non-metadata http(s) targets. */
export function isAllowedPairingProbe(url: URL, method: string): boolean {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  if (isUnsafeProbeHost(url.hostname)) return false;
  return method.toUpperCase() === "GET" && (url.pathname === "/api/health" || url.pathname === "/api/snapshot");
}

/**
 * Dedicated narrow IPC handler for pre-save node pairing probes.
 * Strictly allows only GET /api/health, GET /api/snapshot, and POST /api/ws-ticket.
 */
export async function fetchPairingProbe(
  input: unknown,
  fetchFn: (url: URL, init: RequestInit, timeoutMs: number) => Promise<Response>,
): Promise<HttpProxyResponse> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的配对探测参数");
  const rec = input as { url?: unknown; method?: unknown; authorization?: unknown };
  if (typeof rec.url !== "string" || !URL.canParse(rec.url)) throw new Error("无效的内核地址");
  const url = new URL(rec.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("无效的内核地址");
  if (isUnsafeProbeHost(url.hostname)) {
    throw new Error("拒绝向非法配对探测地址发起请求");
  }
  const method =
    typeof rec.method === "string"
      ? rec.method.toUpperCase()
      : url.pathname === "/api/ws-ticket"
        ? "POST"
        : "GET";
  const allowed =
    (method === "GET" && (url.pathname === "/api/health" || url.pathname === "/api/snapshot")) ||
    (method === "POST" && url.pathname === "/api/ws-ticket");
  if (!allowed) {
    throw new Error("拒绝向非法配对探测地址发起请求");
  }
  const headers: Record<string, string> = {};
  if (typeof rec.authorization === "string" && rec.authorization.trim()) {
    headers.authorization = rec.authorization.trim();
  }
  const res = await fetchFn(
    url,
    { method, headers, redirect: "error", signal: AbortSignal.timeout(5000) },
    5000,
  );
  const bodyText = await res.text();
  return { status: res.status, headers: Object.fromEntries(res.headers), bodyText };
}

/** Dedicated narrow IPC handler for fetching a WebSocket ticket during pre-save node pairing. */
export async function fetchPairingWsTicket(
  input: unknown,
  fetchFn: (url: URL, init: RequestInit, timeoutMs: number) => Promise<Response>,
): Promise<HttpProxyResponse> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的配对探测参数");
  const rec = input as { url?: unknown; authorization?: unknown };
  if (typeof rec.url !== "string" || !URL.canParse(rec.url)) throw new Error("无效的内核地址");
  const url = new URL(rec.url);
  if (url.pathname !== "/api/ws-ticket") {
    throw new Error("拒绝向非法配对探测地址发起请求");
  }
  return fetchPairingProbe({ url: rec.url, method: "POST", authorization: rec.authorization }, fetchFn);
}
