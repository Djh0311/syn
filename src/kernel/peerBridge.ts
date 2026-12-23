import path from "node:path";
import { redactSecrets } from "../shared/redaction";
import { doctorOrigin, RemoteKernelClient } from "../shared/remoteClient";
import { EndpointSelector } from "../shared/remoteClient/endpointSelector";

export const DEFAULT_PEER_BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS = [120_000, 240_000, 300_000] as const;
export const DEFAULT_PEER_TIMEOUT_MS = 5_000;

export interface PeerNodeTarget {
  nodeId: string;
  baseUrl: string;
  alternateUrls?: string[];
  alternateBaseUrls?: string[];
  token?: string;
  isLocal?: boolean;
}

export interface PeerBackoffState {
  failures: number;
  nextRetryAt: number;
  lastError?: string;
}

export interface PeerFetchOptions {
  method?: string;
  headers?: HeadersInit;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  skipIfBackedOff?: boolean;
  trackBackoff?: boolean;
  scope?: string;
  backoffScheduleMs?: readonly number[];
}

export type PeerOnlineListener = (nodeId: string, info: { wasBackedOff: boolean }) => void;

export class PeerBackoffError extends Error {
  readonly code = "PEER_BACKOFF" as const;
  constructor(
    readonly nodeId: string,
    readonly nextRetryAt: number,
  ) {
    super(`Peer ${nodeId} is in offline backoff until ${new Date(nextRetryAt).toISOString()}`);
    this.name = "PeerBackoffError";
  }
}

export function normalizePeerOrigin(baseUrl: string): string {
  return doctorOrigin(baseUrl);
}

const TRANSPORT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

export function isPeerTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; code?: unknown; message?: unknown; cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } };
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  const codes = [e.code, e.cause?.code, ...(e.cause?.errors?.map((sub) => sub.code) ?? [])].filter(
    (c): c is string => typeof c === "string" && c.length > 0,
  );
  if (codes.some((c) => TRANSPORT_FAILURE_CODES.has(c))) return true;
  return typeof e.message === "string" && /fetch failed|timed out|timeout|ECONNREFUSED|EHOSTUNREACH/i.test(e.message);
}

export class PeerBridge {
  private readonly endpoints = new EndpointSelector();
  private readonly backoff = new Map<string, PeerBackoffState>();
  private readonly onlineListeners = new Set<PeerOnlineListener>();
  private readonly scheduleMs: readonly number[];
  private readonly now: () => number;
  private readonly defaultFetch: typeof fetch;

  constructor(opts?: { backoffScheduleMs?: readonly number[]; now?: () => number; fetchImpl?: typeof fetch }) {
    this.scheduleMs = opts?.backoffScheduleMs?.length ? opts.backoffScheduleMs : DEFAULT_PEER_BACKOFF_SCHEDULE_MS;
    this.now = opts?.now ?? Date.now;
    this.defaultFetch = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private backoffKey(nodeId: string, scope?: string): string {
    return scope && scope !== "default" ? `${nodeId}::${scope}` : nodeId;
  }

  isInBackoff(nodeId: string, now = this.now(), scope?: string): boolean {
    const state = this.backoff.get(this.backoffKey(nodeId, scope));
    return Boolean(state && now < state.nextRetryAt);
  }

  getBackoff(nodeId: string, scope?: string): PeerBackoffState | undefined {
    const state = this.backoff.get(this.backoffKey(nodeId, scope));
    return state ? { ...state } : undefined;
  }

  recordFailure(
    nodeId: string,
    detail?: string,
    now = this.now(),
    opts?: { scope?: string; backoffScheduleMs?: readonly number[] },
  ): PeerBackoffState {
    const key = this.backoffKey(nodeId, opts?.scope);
    const prev = this.backoff.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const schedule = opts?.backoffScheduleMs?.length ? opts.backoffScheduleMs : this.scheduleMs;
    const delayMs = schedule[Math.min(failures - 1, schedule.length - 1)]!;
    const next: PeerBackoffState = {
      failures,
      nextRetryAt: now + delayMs,
      ...(detail ? { lastError: redactSecrets(detail).slice(0, 240) } : {}),
    };
    this.backoff.set(key, next);
    return { ...next };
  }

  recordSuccess(nodeId: string, scope?: string): void {
    this.backoff.delete(this.backoffKey(nodeId, scope));
  }

  markPeerOnline(nodeId: string): boolean {
    // Only clear default/transport backoff when a peer comes back online;
    // scoped backoffs (e.g. "suppressions") require that scope's own success to clear.
    const wasBackedOff = this.backoff.delete(this.backoffKey(nodeId));
    for (const listener of [...this.onlineListeners]) {
      try {
        listener(nodeId, { wasBackedOff });
      } catch (err) {
        console.warn(`[PeerBridge] onPeerOnline listener failed for ${nodeId}:`, redactSecrets(String(err)));
      }
    }
    return wasBackedOff;
  }

  onPeerOnline(listener: PeerOnlineListener): () => void {
    this.onlineListeners.add(listener);
    return () => {
      this.onlineListeners.delete(listener);
    };
  }

  clearAll(): void {
    this.backoff.clear();
  }

  async fetch(peer: PeerNodeTarget, apiPath: string, opts: PeerFetchOptions = {}): Promise<Response> {
    const trackBackoff = opts.trackBackoff !== false && !peer.isLocal;
    if (opts.skipIfBackedOff && !peer.isLocal) {
      const now = this.now();
      const scopeBackedOff = opts.scope && this.isInBackoff(peer.nodeId, now, opts.scope);
      const defaultBackedOff = this.isInBackoff(peer.nodeId, now);
      if (scopeBackedOff || defaultBackedOff) {
        const state = this.backoff.get(this.backoffKey(peer.nodeId, scopeBackedOff ? opts.scope : undefined))!;
        throw new PeerBackoffError(peer.nodeId, state.nextRetryAt);
      }
    }
    const origin = normalizePeerOrigin(peer.baseUrl);
    const url = new URL(apiPath, origin);
    if (url.origin !== origin || !url.pathname.startsWith("/api/")) {
      throw new Error(`Invalid peer API path: ${apiPath}`);
    }
    const headers = new Headers(opts.headers);
    const token = peer.token?.trim();
    if (token && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${token}`);
    }
    if (!headers.has("accept")) headers.set("accept", "application/json");
    if (typeof opts.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
    const deadlineSignal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal =
      opts.signal && deadlineSignal ? AbortSignal.any([opts.signal, deadlineSignal]) : (opts.signal ?? deadlineSignal);
    const fetchFn = opts.fetchImpl ?? this.defaultFetch;
    try {
      const alternates = peer.alternateUrls ?? peer.alternateBaseUrls;
      const selected = alternates?.length
        ? await this.endpoints.select(origin, alternates, { signal, fetchImpl: fetchFn, headers })
        : origin;
      signal?.throwIfAborted();
      const init: RequestInit = {
        method: opts.method ?? "GET",
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        redirect: "error",
        ...(signal ? { signal } : {}),
      };
      const canFallback = selected !== origin && /^(GET|HEAD)$/i.test(opts.method ?? "GET");
      let res: Response;
      try {
        res = await fetchFn(new URL(apiPath, selected).href, init);
      } catch (error) {
        this.endpoints.fallback(origin, alternates);
        if (!canFallback || signal?.aborted || !isPeerTransportFailure(error)) throw error;
        res = await fetchFn(url.href, init);
      }
      if ([502, 503, 504].includes(res.status)) {
        this.endpoints.fallback(origin, alternates);
        if (canFallback) {
          await res.body?.cancel();
          res = await fetchFn(url.href, init);
        }
      }
      if (trackBackoff) {
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          this.recordFailure(peer.nodeId, `HTTP ${res.status}`, this.now(), {
            scope: opts.scope,
            backoffScheduleMs: opts.backoffScheduleMs,
          });
        } else {
          this.recordSuccess(peer.nodeId, opts.scope);
        }
      }
      return res;
    } catch (err) {
      if (trackBackoff && !opts.signal?.aborted && isPeerTransportFailure(err)) {
        this.recordFailure(peer.nodeId, err instanceof Error ? err.message : String(err), this.now(), {
          scope: opts.scope,
          backoffScheduleMs: opts.backoffScheduleMs,
        });
      }
      throw err;
    }
  }

  createClient(
    peer: PeerNodeTarget,
    opts?: { timeoutMs?: number; fetchImpl?: typeof fetch; trackBackoff?: boolean; skipIfBackedOff?: boolean },
  ): RemoteKernelClient {
    const origin = normalizePeerOrigin(peer.baseUrl);
    return new RemoteKernelClient(origin, {
      token: peer.token?.trim() || undefined,
      defaultTimeoutMs: opts?.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS,
      fetch: (input, init) => {
        const target = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
        return this.fetch(peer, `${target.pathname}${target.search}`, {
          method: init?.method,
          headers: init?.headers,
          body: typeof init?.body === "string" ? init.body : undefined,
          signal: init?.signal ?? undefined,
          timeoutMs: opts?.timeoutMs,
          fetchImpl: opts?.fetchImpl,
          trackBackoff: opts?.trackBackoff,
          skipIfBackedOff: opts?.skipIfBackedOff,
        });
      },
    });
  }
}

const DEFAULT_SCOPE = "__default__";
const scopedBridges = new Map<string, PeerBridge>();

function normalizeScope(scopeKey?: string): string {
  return scopeKey ? path.resolve(scopeKey) : DEFAULT_SCOPE;
}

export function createPeerBridge(opts?: {
  backoffScheduleMs?: readonly number[];
  now?: () => number;
  fetchImpl?: typeof fetch;
}): PeerBridge {
  return new PeerBridge(opts);
}

export function getPeerBridge(scopeKey?: string): PeerBridge {
  const key = normalizeScope(scopeKey);
  let bridge = scopedBridges.get(key);
  if (!bridge) {
    bridge = new PeerBridge();
    scopedBridges.set(key, bridge);
  }
  return bridge;
}

export function markPeerOnline(nodeId: string, scopeKey?: string): boolean {
  if (scopeKey !== undefined) {
    return getPeerBridge(scopeKey).markPeerOnline(nodeId);
  }
  let anyCleared = false;
  if (!scopedBridges.has(DEFAULT_SCOPE)) scopedBridges.set(DEFAULT_SCOPE, new PeerBridge());
  for (const bridge of scopedBridges.values()) {
    if (bridge.markPeerOnline(nodeId)) anyCleared = true;
  }
  return anyCleared;
}

export function resetPeerBridgeForTest(scopeKey?: string): void {
  if (scopeKey !== undefined) {
    scopedBridges.delete(normalizeScope(scopeKey));
    return;
  }
  scopedBridges.clear();
}
