import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function parseIpv6Hextets(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  let work = ip;
  const lastColon = work.lastIndexOf(":");
  const tail = lastColon >= 0 ? work.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    if (net.isIP(tail) !== 4) return null;
    const octets = tail.split(".").map((n) => Number(n));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    const val = Number.parseInt(g, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.push(val);
  }
  return out;
}

/** Loopback targets must always bypass HTTP(S)_PROXY so local kernel/gateway IPC stays direct. */
export function isLoopbackHost(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (!host) return false;
  const domainHost = host.endsWith(".") ? host.slice(0, -1) : host;
  if (domainHost === "localhost" || domainHost.endsWith(".localhost")) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const firstOctet = Number(host.split(".")[0]);
    return firstOctet === 127 || host === "0.0.0.0";
  }
  if (ipVersion === 6) {
    const groups = parseIpv6Hextets(host);
    if (!groups) return false;
    // ::1
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    ) {
      return true;
    }
    // IPv4-mapped IPv6 ::ffff:127.0.0.0/104 (covers ::ffff:127.x.x.x and ::ffff:7f00:0..::ffff:7fff:ffff)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff &&
      ((groups[6] >> 8) & 0xff) === 127
    ) {
      return true;
    }
  }
  return false;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function parseNoProxyRule(rawRule: string): { host: string; port?: string } | null {
  const trimmed = rawRule.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "*") return { host: "*" };
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    const port = rest.startsWith(":") ? rest.slice(1) : undefined;
    return { host, ...(port ? { port } : {}) };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (/^\d+$/.test(portPart)) {
      return { host: trimmed.slice(0, colonIdx), port: portPart };
    }
  }
  return { host: trimmed };
}

export function matchesNoProxy(targetUrl: URL, noProxyRaw: string): boolean {
  if (!noProxyRaw.trim()) return false;
  const targetHost = stripIpv6Brackets(targetUrl.hostname.toLowerCase());
  const targetPort = effectivePort(targetUrl);

  for (const rawEntry of noProxyRaw.split(",")) {
    const rule = parseNoProxyRule(rawEntry);
    if (!rule) continue;
    if (rule.host === "*") return true;
    if (rule.port && rule.port !== targetPort) continue;

    const normalized = rule.host.replace(/^\*\./, "").replace(/^\./, "");
    if (!normalized) continue;
    if (net.isIP(normalized)) {
      if (targetHost === normalized) return true;
      continue;
    }
    if (targetHost === normalized || targetHost.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

function parseProxyUrlCandidate(raw?: string): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    console.warn("[envProxyFetch] 忽略无效代理地址 (code=invalid_proxy_url)");
    return null;
  }
}

/**
 * Resolve the effective HTTP(S) proxy URL for a target URL from standard environment variables.
 * Returns `null` when the target is loopback, matched by `NO_PROXY`, or no proxy is configured.
 */
export function resolveProxyForUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") return null;
  if (isLoopbackHost(targetUrl.hostname)) return null;
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? "";
  if (noProxy && matchesNoProxy(targetUrl, noProxy)) return null;

  const candidates =
    targetUrl.protocol === "https:"
      ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of candidates) {
    const parsed = parseProxyUrlCandidate(raw);
    if (parsed) return parsed;
  }
  return null;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function toAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function nodeHeadersToWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [key, val] of Object.entries(rawHeaders)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) out.append(key, item);
    } else {
      out.set(key, val);
    }
  }
  return out;
}

function normalizeBodyToBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  throw new Error("envProxyFetch 暂不支持流式请求体");
}

export interface EnvProxyFetchOptions {
  tlsOptions?: Pick<tls.ConnectionOptions, "ca" | "rejectUnauthorized">;
}

function createSingleUseTunnelAgent(tunnelSocket: tls.TLSSocket): https.Agent {
  let consumed = false;
  class SingleUseTunnelAgent extends https.Agent {
    override createConnection(
      _options: https.RequestOptions,
      callback?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      if (consumed) {
        const err = new Error("单次 CONNECT 隧道 Agent 不可复用");
        if (callback) {
          callback(err, tunnelSocket);
          return null;
        }
        throw err;
      }
      consumed = true;
      return tunnelSocket;
    }
  }
  return new SingleUseTunnelAgent({ keepAlive: false, maxSockets: 1 });
}

async function openConnectTunnel(
  proxyUrl: URL,
  targetUrl: URL,
  signal?: AbortSignal | null,
  tlsOptions?: Pick<tls.ConnectionOptions, "ca" | "rejectUnauthorized">,
): Promise<tls.TLSSocket> {
  if (signal?.aborted) throw toAbortError(signal);
  const rawTargetHost = stripIpv6Brackets(targetUrl.hostname);
  const targetPort = Number(effectivePort(targetUrl));
  const authority = net.isIPv6(rawTargetHost) ? `[${rawTargetHost}]:${targetPort}` : `${rawTargetHost}:${targetPort}`;
  const proxyPort = Number(effectivePort(proxyUrl));
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  const transport = proxyUrl.protocol === "https:" ? https : http;

  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    let activeSocket: net.Socket | undefined;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeSocket?.destroy();
      reject(err);
    };
    const onAbort = () => {
      connectReq.destroy();
      fail(toAbortError(signal!));
    };

    const connectReq = transport.request({
      hostname: stripIpv6Brackets(proxyUrl.hostname),
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    connectReq.once("error", (err) => fail(err));
    connectReq.once("connect", (proxyRes, socket, head) => {
      activeSocket = socket;
      if (signal?.aborted) {
        fail(toAbortError(signal));
        return;
      }
      if (proxyRes.statusCode !== 200) {
        fail(new Error(`代理 CONNECT 隧道建立失败: HTTP ${proxyRes.statusCode ?? "unknown"}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      const tlsSocket = tls.connect({
        socket,
        servername: net.isIP(rawTargetHost) ? undefined : rawTargetHost,
        ...(tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}),
        ...(tlsOptions?.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: tlsOptions.rejectUnauthorized }
          : {}),
      });
      activeSocket = tlsSocket;
      tlsSocket.once("error", (err) => fail(err));
      tlsSocket.once("secureConnect", () => {
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolve(tlsSocket);
      });
    });
    connectReq.end();
  });
}

async function sendSingleProxiedRequest(opts: {
  targetUrl: URL;
  proxyUrl: URL;
  method: string;
  headers: Headers;
  body?: Buffer;
  signal?: AbortSignal | null;
  tlsOptions?: Pick<tls.ConnectionOptions, "ca" | "rejectUnauthorized">;
}): Promise<http.IncomingMessage> {
  const { targetUrl, proxyUrl, method, headers, body, signal, tlsOptions } = opts;
  if (signal?.aborted) throw toAbortError(signal);

  const reqHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    reqHeaders[key] = value;
  });
  if (!headers.has("host")) {
    reqHeaders.host = targetUrl.host;
  }
  if (body && !headers.has("content-length")) {
    reqHeaders["content-length"] = String(body.length);
  }

  let tunnelSocket: tls.TLSSocket | undefined;
  let tunnelAgent: https.Agent | undefined;
  if (targetUrl.protocol === "https:") {
    tunnelSocket = await openConnectTunnel(proxyUrl, targetUrl, signal, tlsOptions);
    tunnelAgent = createSingleUseTunnelAgent(tunnelSocket);
  } else {
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    if (proxyAuth && !headers.has("proxy-authorization")) {
      reqHeaders["proxy-authorization"] = proxyAuth;
    }
  }

  return await new Promise<http.IncomingMessage>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const disposeTunnel = () => {
      tunnelAgent?.destroy();
      if (tunnelSocket && !tunnelSocket.destroyed) {
        tunnelSocket.destroy();
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      disposeTunnel();
      reject(err);
    };
    const onAbort = () => {
      const abortErr = toAbortError(signal!);
      req.destroy(abortErr);
      fail(abortErr);
    };

    if (tunnelSocket && tunnelAgent) {
      req = https.request({
        hostname: stripIpv6Brackets(targetUrl.hostname),
        port: Number(effectivePort(targetUrl)),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers: reqHeaders,
        agent: tunnelAgent,
      });
    } else {
      const transport = proxyUrl.protocol === "https:" ? https : http;
      req = transport.request({
        hostname: stripIpv6Brackets(proxyUrl.hostname),
        port: Number(effectivePort(proxyUrl)),
        path: targetUrl.href,
        method,
        headers: reqHeaders,
      });
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", (err) => fail(err));
    req.once("response", (res) => {
      if (settled) {
        res.destroy();
        disposeTunnel();
        return;
      }
      settled = true;
      if (tunnelAgent) {
        res.once("close", () => {
          tunnelAgent?.destroy();
        });
      }
      if (signal) {
        const onStreamAbort = () => {
          res.destroy(toAbortError(signal));
          disposeTunnel();
        };
        if (signal.aborted) {
          cleanup();
          res.destroy(toAbortError(signal));
          disposeTunnel();
          reject(toAbortError(signal));
          return;
        }
        cleanup();
        signal.addEventListener("abort", onStreamAbort, { once: true });
        res.once("close", () => signal.removeEventListener("abort", onStreamAbort));
        res.once("end", () => signal.removeEventListener("abort", onStreamAbort));
      } else {
        cleanup();
      }
      resolve(res);
    });

    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

/**
 * Create a `fetch`-compatible function that honors process `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
 * environment variables for outbound requests while keeping loopback addresses direct.
 */
export function createEnvProxyFetch(
  env?: NodeJS.ProcessEnv,
  fallbackFetch: typeof fetch = globalThis.fetch,
  options?: EnvProxyFetchOptions,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const activeEnv = env ?? process.env;
    const baseReq = input instanceof Request ? input : null;
    let currentUrl = new URL(baseReq ? baseReq.url : String(input));
    let method = (init?.method ?? baseReq?.method ?? "GET").toUpperCase();
    let headers = new Headers(baseReq?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    const redirectMode = init?.redirect ?? baseReq?.redirect ?? "follow";
    const signal = init?.signal ?? baseReq?.signal ?? null;
    let bodyBuf = normalizeBodyToBuffer(init?.body);

    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const proxyUrl = resolveProxyForUrl(currentUrl, activeEnv);
      if (!proxyUrl) {
        if (hops === 0 && !baseReq) {
          return await fallbackFetch(currentUrl, init);
        }
        return await fallbackFetch(currentUrl, {
          method,
          headers,
          redirect: redirectMode,
          ...(signal ? { signal } : {}),
          ...(bodyBuf !== undefined ? { body: new Uint8Array(bodyBuf) } : {}),
        });
      }

      const incoming = await sendSingleProxiedRequest({
        targetUrl: currentUrl,
        proxyUrl,
        method,
        headers,
        body: bodyBuf,
        signal,
        tlsOptions: options?.tlsOptions,
      });
      const status = incoming.statusCode ?? 200;
      const statusText = incoming.statusMessage ?? "";
      const resHeaders = nodeHeadersToWebHeaders(incoming.headers);
      const location = resHeaders.get("location");

      if (REDIRECT_STATUSES.has(status) && location) {
        if (redirectMode === "error") {
          incoming.destroy();
          throw new TypeError(`Redirect blocked (${status} -> ${location})`);
        }
        if (redirectMode === "follow") {
          incoming.resume();
          const nextUrl = new URL(location, currentUrl);
          if (nextUrl.origin !== currentUrl.origin) {
            headers.delete("authorization");
            headers.delete("cookie");
          }
          if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
            method = "GET";
            bodyBuf = undefined;
            headers.delete("content-length");
            headers.delete("content-type");
          }
          currentUrl = nextUrl;
          continue;
        }
      }

      if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
        incoming.resume();
        return new Response(null, { status, statusText, headers: resHeaders });
      }
      const webStream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      return new Response(webStream, { status, statusText, headers: resHeaders });
    }

    throw new TypeError(`Too many redirects (>${MAX_REDIRECTS})`);
  }) as typeof fetch;
}
