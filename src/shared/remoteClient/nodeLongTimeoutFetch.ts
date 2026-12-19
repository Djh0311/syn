import type http from "node:http";
import type https from "node:https";
import type { Readable } from "node:stream";

/**
 * Node 24's built-in undici `fetch` enforces a default 300,000ms `headersTimeout`,
 * which terminates 660s long-running kernel operations before their application-level
 * timeout expires. Requests exceeding this threshold in Node/Electron main use
 * native `node:http` / `node:https` with an explicit matching socket timeout.
 */
export const LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS = 290_000;

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

type NodeHttpModule = typeof http;
type NodeHttpsModule = typeof https;
type NodeStreamModule = { Readable: typeof Readable };

export function isNodeHttpRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    typeof process.versions?.node === "string"
  );
}

async function loadNodeBuiltin<T>(name: "http" | "https" | "stream"): Promise<T> {
  const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
  if (typeof proc.getBuiltinModule === "function") {
    const mod = proc.getBuiltinModule(`node:${name}`);
    if (mod) return mod as T;
  }
  const specifier = `node:${name}`;
  return (await import(/* @vite-ignore */ specifier)) as T;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function toAbortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  if (reason && typeof reason === "object" && "name" in reason) {
    return reason as Error;
  }
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function createTimeoutError(timeoutMs: number): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError");
  }
  const err = new Error(`Request timed out after ${timeoutMs}ms`) as Error & { code?: string };
  err.name = "TimeoutError";
  err.code = "ETIMEDOUT";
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

async function normalizeBodyToBytes(
  body: BodyInit | null | undefined,
  headers: Headers,
): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    return new TextEncoder().encode(body.toString());
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = value instanceof Uint8Array ? value : new Uint8Array(value);
        chunks.push(part);
        total += part.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
  throw new TypeError("Unsupported request body for long-timeout Node HTTP transport");
}

async function sendSingleNodeRequest(opts: {
  url: URL;
  method: string;
  headers: Headers;
  body?: Uint8Array;
  signal?: AbortSignal | null;
  timeoutMs: number;
  httpMod: NodeHttpModule;
  httpsMod: NodeHttpsModule;
}): Promise<http.IncomingMessage> {
  const { url, method, headers, body, signal, timeoutMs, httpMod, httpsMod } = opts;
  if (signal?.aborted) throw toAbortReason(signal);

  const reqHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    reqHeaders[key] = value;
  });
  if (body !== undefined && !headers.has("content-length")) {
    reqHeaders["content-length"] = String(body.byteLength);
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 660_000;
  const transport = url.protocol === "https:" ? httpsMod : httpMod;

  return await new Promise<http.IncomingMessage>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      const abortErr = toAbortReason(signal!);
      req.destroy(abortErr);
      fail(abortErr);
    };

    req = transport.request({
      protocol: url.protocol,
      hostname: stripIpv6Brackets(url.hostname),
      port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method,
      headers: reqHeaders,
      timeout: effectiveTimeoutMs,
    });

    req.once("timeout", () => {
      const timeoutErr = createTimeoutError(effectiveTimeoutMs);
      req.destroy(timeoutErr);
      fail(timeoutErr);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", (err) => fail(err));
    req.once("response", (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      if (signal) {
        const onStreamAbort = () => {
          res.destroy(toAbortReason(signal));
        };
        if (signal.aborted) {
          cleanup();
          const abortErr = toAbortReason(signal);
          res.destroy(abortErr);
          reject(abortErr);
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

    if (body && body.byteLength > 0) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Fetch-compatible HTTP(S) client built directly on Node's `http.request` / `https.request`
 * so long-running requests (> 290s, e.g. 660s) are not cut off by undici's 300s `headersTimeout`.
 */
export async function nodeLongTimeoutFetch(
  input: string | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const [httpMod, httpsMod, streamMod] = await Promise.all([
    loadNodeBuiltin<NodeHttpModule>("http"),
    loadNodeBuiltin<NodeHttpsModule>("https"),
    loadNodeBuiltin<NodeStreamModule>("stream"),
  ]);

  let currentUrl = input instanceof URL ? new URL(input.href) : new URL(String(input));
  if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
    throw new TypeError(`Unsupported protocol: ${currentUrl.protocol}`);
  }
  let method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  const redirectMode = init?.redirect ?? "follow";
  const signal = init?.signal ?? null;
  let bodyBytes = await normalizeBodyToBytes(init?.body, headers);

  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const incoming = await sendSingleNodeRequest({
      url: currentUrl,
      method,
      headers,
      body: bodyBytes,
      signal,
      timeoutMs,
      httpMod,
      httpsMod,
    });
    const status = incoming.statusCode ?? 200;
    const statusText = incoming.statusMessage ?? "";
    const resHeaders = nodeHeadersToWebHeaders(incoming.headers);
    const location = resHeaders.get("location");

    if (REDIRECT_STATUSES.has(status) && location) {
      if (redirectMode === "error") {
        incoming.destroy();
        throw new TypeError(`Redirect blocked (${status})`);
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
          bodyBytes = undefined;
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
    const webStream = streamMod.Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    return new Response(webStream, { status, statusText, headers: resHeaders });
  }

  throw new TypeError(`Too many redirects (>${MAX_REDIRECTS})`);
}
