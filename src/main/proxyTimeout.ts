import { createDesktopProxyErrorEnvelope } from "../shared/errorEnvelope";
import type { HttpProxyResponse } from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import {
  LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS,
  isNodeHttpRuntime,
  nodeLongTimeoutFetch,
} from "../shared/remoteClient/nodeLongTimeoutFetch";
import { resolveRequestTimeoutMs } from "../shared/remoteClientTimeout";

export const DEFAULT_PROXY_TIMEOUT_MS = 120_000;

// Unify Electron HTTP proxy timeout with RemoteKernelClient so all timeout tiers
// (extended retry-load/entry probes, quota refresh, and 660s long-running tasks)
// are derived solely from src/shared/remoteClientTimeout.ts.
export function proxyTimeoutMs(_method: string, pathname: string, body?: BodyInit | null): number {
  return resolveRequestTimeoutMs(pathname, body, DEFAULT_PROXY_TIMEOUT_MS);
}

/**
 * Dispatch an Electron main-process HTTP request, bypassing undici's 300s `headersTimeout`
 * via native Node `http.request` / `https.request` whenever `timeoutMs > 290_000`.
 */
export function fetchForDesktopProxy(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  timeoutMs?: number,
  defaultFetch: typeof fetch = globalThis.fetch,
): Promise<Response> {
  if (
    typeof timeoutMs === "number" &&
    timeoutMs > LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS &&
    !(input instanceof Request) &&
    isNodeHttpRuntime()
  ) {
    return nodeLongTimeoutFetch(input, init, timeoutMs);
  }
  return defaultFetch(input, init);
}

export function extractTransportErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const row = error as { code?: unknown; cause?: { code?: unknown }; name?: unknown };
  if (typeof row.code === "string" && row.code.trim()) return row.code.trim();
  if (row.cause && typeof row.cause === "object" && typeof row.cause.code === "string" && row.cause.code.trim()) {
    return row.cause.code.trim();
  }
  return undefined;
}

/**
 * Formats a transport failure in Electron's syn:http IPC bridge into a structured
 * HttpProxyResponse preserving timeout vs connection error vs cancellation.
 */
export function formatProxyTransportError(
  error: unknown,
  abortedByCaller: boolean,
): HttpProxyResponse | { throwMessage: string } {
  if (abortedByCaller) {
    return { status: 499, headers: {}, cancelled: true };
  }
  if (error instanceof Error && error.message === "响应超过 64 MiB") {
    return { throwMessage: "响应超过 64 MiB" };
  }
  if (error instanceof Error && ["无效的内核地址", "无效的内核路径"].includes(error.message)) {
    return { throwMessage: error.message };
  }
  const errCode = extractTransportErrorCode(error);
  const isTimeout =
    (error instanceof Error && error.name === "TimeoutError") ||
    errCode === "ETIMEDOUT" ||
    errCode === "UND_ERR_CONNECT_TIMEOUT" ||
    errCode === "UND_ERR_HEADERS_TIMEOUT" ||
    errCode === "UND_ERR_BODY_TIMEOUT";
  if (isTimeout) {
    const code = errCode && errCode !== "TimeoutError" ? errCode : "gateway_timeout";
    const message = "请求内核超时，请稍后重试";
    const errorEnvelope = createDesktopProxyErrorEnvelope({
      code,
      message,
      status: 504,
      category: "timeout",
      retryable: true,
    });
    return {
      status: 504,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({
        error: errorEnvelope.redactedText,
        code: errorEnvelope.code,
        status: 504,
        errorEnvelope,
      }),
    };
  }
  if (error instanceof Error && (error.name === "AbortError" || ["Aborted", "请求已取消"].includes(error.message))) {
    return { status: 499, headers: {}, cancelled: true };
  }
  const rawMessage = error instanceof Error ? error.message : "内核连接失败";
  const safeDetail = redactSecrets(rawMessage).split(/\r?\n/, 1)[0].slice(0, 200) || "内核连接失败";
  const code = errCode ?? "kernel_unreachable";
  const message = `内核连接失败 (${code}): ${safeDetail}`;
  const errorEnvelope = createDesktopProxyErrorEnvelope({
    code,
    message,
    status: 502,
    category: "network",
    retryable: true,
  });
  return {
    status: 502,
    headers: { "content-type": "application/json" },
    bodyText: JSON.stringify({
      error: errorEnvelope.redactedText,
      code: errorEnvelope.code,
      status: 502,
      errorEnvelope,
    }),
  };
}
