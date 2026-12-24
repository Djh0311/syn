import { z } from "zod";
import { buildTraceHeaders, extractTraceHeaders, type TraceContext } from "../contracts/trace";
import { buildErrorEnvelope, sanitizePublicErrorCode, sanitizePublicErrorEnvelope } from "../errorEnvelope";
import * as M3 from "../protocol";
import { KernelSnapshot, WsServerMessage, type WsEventPayload } from "../protocol";
import { redactSecrets } from "../redaction";
import { doctorOrigin, readJson, readStreamBytes, recoverPartialThreadRuntimeInfo } from "../remoteClientHelpers";
import { DEFAULT_REQUEST_TIMEOUT_MS, resolveRequestTimeoutMs } from "../remoteClientTimeout";
import { EndpointSelector } from "./endpointSelector";
import {
  LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS,
  isNodeHttpRuntime,
  nodeLongTimeoutFetch,
} from "./nodeLongTimeoutFetch";
import {
  REMOTE_SOCKET_POLICY as policy,
  RemoteSocketHealthMonitor,
  RemoteSocketReconnectPolicy,
  type RemoteSocketRoundtripSample,
  isUnauthorizedRemoteSocketClose,
} from "../socketPolicy";

export const okResponse = z.object({ ok: z.boolean() });
export const commandResponse = okResponse.extend({ result: z.unknown().optional() });

export { doctorOrigin };

export class RemoteHttpError extends Error {
  moduleId?: string;
  retryAfterMs?: number;
  code?: string;
  ticket?: M3.GavelTicket;
  ruleId?: string;
  reason?: string;
  errorEnvelope?: M3.ErrorEnvelope;
  runtime?: M3.ThreadRuntimeInfo;
  runtimeValidationError?: string;
  constructor(
    readonly status: number,
    readonly detail?: string,
  ) {
    super(detail ? `Kernel HTTP ${status}: ${detail}` : `Kernel HTTP ${status}`);
  }
}

export interface RemoteKernelTransport {
  alternateUrls?: string[];
  alternateBaseUrls?: string[];
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  token?: string;
  trace?: Partial<TraceContext>;
  defaultTimeoutMs?: number;
}

export type RemoteConnectionProbeStage = "snapshot" | "ws-ticket" | "websocket" | "roundtrip";
export interface RemoteConnectionProbeResult {
  ok: boolean;
  elapsedMs: number;
  steps: Array<{ stage: RemoteConnectionProbeStage; elapsedMs: number }>;
  failedStage?: RemoteConnectionProbeStage | "authentication";
  error?: string;
}

export class RemoteKernelTransportBase {
  lastReceipt: M3.ActionReceipt | null = null;
  protected readonly origin: string;
  protected readonly fetcher: typeof fetch;
  protected readonly hasCustomFetch: boolean;
  protected readonly Socket: typeof WebSocket;
  protected readonly token?: string;
  protected readonly trace?: TraceContext;
  protected readonly defaultTimeoutMs: number;
  protected readonly alternateBaseUrls: string[];
  private readonly endpoints = new EndpointSelector();
  private activeOrigin: string;

  constructor(baseUrl: string, transport: RemoteKernelTransport = {}) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("Kernel URL requires HTTP or HTTPS");
    }
    this.origin = url.origin;
    this.activeOrigin = this.origin;
    const rawAlternates = transport.alternateUrls ?? transport.alternateBaseUrls ?? [];
    this.alternateBaseUrls = rawAlternates.map((base) => doctorOrigin(base));
    this.hasCustomFetch = transport.fetch !== undefined;
    this.fetcher = transport.fetch ?? globalThis.fetch;
    this.Socket = transport.WebSocket ?? globalThis.WebSocket;
    this.token = transport.token?.trim() || undefined;
    this.trace = transport.trace ? extractTraceHeaders(buildTraceHeaders(transport.trace)) : undefined;
    this.defaultTimeoutMs = transport.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  getActiveOrigin(): string {
    return this.activeOrigin;
  }

  private buildHeaders(initHeaders?: HeadersInit, hasJsonBody?: boolean): Headers {
    const headers = new Headers(initHeaders);
    if (this.token && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${this.token}`);
    }
    if (hasJsonBody && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (this.trace) {
      for (const [key, value] of Object.entries(buildTraceHeaders(this.trace))) {
        if (!headers.has(key)) headers.set(key, value);
      }
    }
    return headers;
  }

  private async fetchChecked(path: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin || !url.pathname.startsWith("/api/")) {
      throw new Error("Invalid kernel API path");
    }
    const headers = this.buildHeaders(init.headers, typeof init.body === "string");
    const timeoutMs = resolveRequestTimeoutMs(url.pathname, init.body, this.defaultTimeoutMs);
    const deadlineSignal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal =
      init.signal && deadlineSignal ? AbortSignal.any([init.signal, deadlineSignal]) : (init.signal ?? deadlineSignal);
    const reqInit: RequestInit = { ...init, ...(signal ? { signal } : {}), headers, redirect: "error" };
    const useNodeLongTransport =
      !this.hasCustomFetch &&
      timeoutMs > LONG_TIMEOUT_TRANSPORT_THRESHOLD_MS &&
      isNodeHttpRuntime();
    const selected = this.alternateBaseUrls.length
      ? await this.endpoints.select(this.origin, this.alternateBaseUrls, {
          signal: signal ?? undefined, fetchImpl: this.fetcher, headers: this.buildHeaders(),
        })
      : this.origin;
    signal?.throwIfAborted();
    const send = (origin: string) => useNodeLongTransport
      ? nodeLongTimeoutFetch(new URL(path, origin), reqInit, timeoutMs)
      : this.fetcher(new URL(path, origin), reqInit);
    const canFallback = selected !== this.origin && /^(GET|HEAD)$/i.test(init.method ?? "GET");
    let response: Response;
    this.activeOrigin = selected;
    try {
      response = await send(selected);
    } catch (error) {
      this.endpoints.fallback(this.origin, this.alternateBaseUrls);
      if (!canFallback || signal?.aborted) throw error;
      this.activeOrigin = this.origin;
      response = await send(this.origin);
    }
    if ([502, 503, 504].includes(response.status)) {
      this.endpoints.fallback(this.origin, this.alternateBaseUrls);
      if (canFallback) {
        await response.body?.cancel();
        this.activeOrigin = this.origin;
        response = await send(this.origin);
      }
    }
    if (!response.ok) {
      const raw = await readStreamBytes(response).then(b => new TextDecoder().decode(b)).catch(() => "");
      let payload: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        /* Older kernels return text. */
      }
      const messageText = typeof payload?.error === "string" ? redactSecrets(payload.error) : redactSecrets(raw).slice(0, 300);
      const error = new RemoteHttpError(response.status, messageText);
      const safeCode = sanitizePublicErrorCode(payload?.code);
      if (typeof safeCode === "string") error.code = safeCode;
      else if (typeof safeCode === "number") error.code = String(safeCode);
      if (typeof payload?.reason === "string") error.reason = redactSecrets(payload.reason);
      if (typeof payload?.ruleId === "string") error.ruleId = payload.ruleId;
      if (typeof payload?.retryAfterMs === "number") error.retryAfterMs = payload.retryAfterMs;
      if (typeof payload?.moduleId === "string") error.moduleId = payload.moduleId;
      if (payload?.ticket) error.ticket = M3.GavelTicket.parse(payload.ticket);
      if (payload?.errorEnvelope) {
        const parsedEnv = M3.ErrorEnvelope.safeParse(payload.errorEnvelope);
        if (parsedEnv.success) {
          error.errorEnvelope = parsedEnv.data;
        } else {
          const sanitized = sanitizePublicErrorEnvelope(payload.errorEnvelope, { statusHint: response.status });
          if (sanitized) error.errorEnvelope = sanitized;
        }
      } else if (
        (response.status === 502 || response.status === 504) &&
        typeof safeCode === "string" &&
        /^(?:gateway_timeout|kernel_unreachable|upstream_unreachable|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_.*)$/i.test(
          safeCode,
        )
      ) {
        error.errorEnvelope = buildErrorEnvelope({
          code: safeCode,
          message: messageText,
          status: response.status,
          source: "desktop_proxy",
        });
      }
      if (payload?.runtime) {
        const parsedRt = M3.ThreadRuntimeInfo.safeParse(payload.runtime);
        if (parsedRt.success) {
          error.runtime = parsedRt.data;
        } else {
          error.runtimeValidationError = parsedRt.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
          const recovered = recoverPartialThreadRuntimeInfo(payload.runtime);
          if (recovered) error.runtime = recovered;
        }
      }
      throw error;
    }
    return response;
  }

  async request<T>(path: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchChecked(path, init);
    const body = await readJson(response);
    const receipt = M3.ActionReceipt.safeParse(body && typeof body === "object" && "receipt" in body ? body.receipt : undefined);
    if (receipt.success) this.lastReceipt = receipt.data;
    return schema.parse(body);
  }

  async requestBinary(
    path: string,
    signal?: AbortSignal,
    onHeaders?: (headers: Headers) => void,
  ): Promise<{ contentType: string; data: ArrayBuffer }> {
    const response = await this.fetchChecked(path, { signal });
    onHeaders?.(response.headers);
    const bytes = await readStreamBytes(response);
    const buffer = new Uint8Array(bytes).buffer;
    return {
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      data: buffer,
    };
  }

  private async socketTicket(signal: AbortSignal): Promise<string> {
    const { ticket } = await this.request(
      "/api/ws-ticket",
      z.object({ ticket: z.string().min(1) }),
      { method: "POST", signal },
    );
    return ticket;
  }

  private createSocket(epoch: string, seq: number, ticket: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const url = new URL("/ws", this.activeOrigin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams({ ticket, epoch, lastSeenSeq: String(seq) }).toString();
    return new this.Socket(url);
  }

  async openSocket(epoch: string, seq: number, signal: AbortSignal) {
    return this.createSocket(epoch, seq, await this.socketTicket(signal), signal);
  }

  async probeConnection(
    signal?: AbortSignal,
    onStage?: (stage: RemoteConnectionProbeStage) => void,
  ): Promise<RemoteConnectionProbeResult> {
    const result = await this.probeConnectionWithSnapshot(signal, onStage);
    return {
      ok: result.ok,
      elapsedMs: result.elapsedMs,
      steps: result.steps,
      ...(result.failedStage === undefined ? {} : { failedStage: result.failedStage }),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  }

  async probeConnectionWithSnapshot(
    signal?: AbortSignal,
    onStage?: (stage: RemoteConnectionProbeStage) => void,
  ): Promise<RemoteConnectionProbeResult & { snapshot?: KernelSnapshot }> {
    // Keep receipts, sockets and projection cursors separate from the live client.
    const probe = new RemoteKernelTransportBase(this.origin, {
      fetch: this.hasCustomFetch ? this.fetcher : undefined,
      WebSocket: this.Socket,
      token: this.token,
      trace: this.trace,
      defaultTimeoutMs: this.defaultTimeoutMs,
      alternateBaseUrls: this.alternateBaseUrls,
    });
    const started = performance.now();
    const steps: RemoteConnectionProbeResult["steps"] = [];
    let stage: RemoteConnectionProbeStage = "snapshot";
    let stageStarted = started;
    const finishStage = () => steps.push({ stage, elapsedMs: Math.round(performance.now() - stageStarted) });
    const moveTo = (next: RemoteConnectionProbeStage) => {
      finishStage();
      stage = next;
      stageStarted = performance.now();
      onStage?.(stage);
    };
    const deadline = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const setBudget = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => deadline.abort(new DOMException("Connection step timed out", "TimeoutError")), ms);
    };
    let socket: WebSocket | undefined;
    try {
      combinedSignal.throwIfAborted();
      onStage?.(stage);
      setBudget(policy.snapshotTimeoutMs);
      const snapshot = await probe.request("/api/snapshot", KernelSnapshot, { signal: combinedSignal });
      combinedSignal.throwIfAborted();
      moveTo("ws-ticket");
      setBudget(policy.connectTimeoutMs);
      const ticket = await probe.socketTicket(combinedSignal);
      combinedSignal.throwIfAborted();
      moveTo("websocket");
      socket = probe.createSocket(snapshot.epoch, snapshot.seq, ticket, combinedSignal);
      await probeSocketRoundtrip(socket, combinedSignal, () => moveTo("roundtrip"));
      combinedSignal.throwIfAborted();
      finishStage();
      return { ok: true, elapsedMs: Math.round(performance.now() - started), steps, snapshot };
    } catch (error) {
      signal?.throwIfAborted();
      finishStage();
      const failure = deadline.signal.aborted ? deadline.signal.reason : error;
      return {
        ok: false,
        elapsedMs: Math.round(performance.now() - started),
        steps,
        failedStage: error instanceof RemoteHttpError && [401, 403].includes(error.status) ? "authentication" : stage,
        error: redactSecrets(failure instanceof Error ? failure.message : String(failure)),
      };
    } finally {
      clearTimeout(timer);
      if (socket && socket.readyState < 2) socket.close();
    }
  }
}

function probeSocketRoundtrip(socket: WebSocket, signal: AbortSignal, onOpen: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const finish = (error?: unknown) => {
      signal.removeEventListener("abort", aborted);
      socket.removeEventListener("open", opened);
      socket.removeEventListener("message", message);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", closed);
      if (error === undefined) resolve();
      else reject(error);
    };
    const aborted = () => finish(signal.reason);
    const opened = () => {
      try {
        onOpen();
        socket.send(JSON.stringify({ type: "ping", id, sentAt: Date.now() }));
      } catch (error) { finish(error); }
    };
    const message = (event: MessageEvent) => {
      try {
        const frame = WsServerMessage.parse(JSON.parse(String(event.data)));
        if (frame.type === "pong" && frame.id === id) finish();
      } catch { /* Replayed events are unrelated to the correlated probe. */ }
    };
    const failed = () => finish(new Error("WebSocket connection failed"));
    const closed = (event: CloseEvent) => finish(
      isUnauthorizedRemoteSocketClose(event.code, event.reason)
        ? new RemoteHttpError(401, "WebSocket authorization failed")
        : new Error(`WebSocket closed before probe completed (${event.code})`),
    );
    signal.addEventListener("abort", aborted, { once: true });
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("message", message);
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("close", closed, { once: true });
    if (signal.aborted) aborted();
    else if (socket.readyState === 1) opened();
  });
}

export type SocketConnectionState = "online" | "reconnecting" | "offline" | "unauthorized";

export interface RemoteSocketClient {
  snapshot(signal?: AbortSignal): Promise<KernelSnapshot>;
  openSocket(epoch: string, seq: number, signal: AbortSignal): Promise<WebSocket>;
}

export interface RemoteSocketHandlers {
  onSnapshot(snapshot: KernelSnapshot): void;
  onEvent(event: WsEventPayload, cursor: { epoch: string; seq: number }): void;
  onStatusChange?(state: SocketConnectionState): void;
  onHeartbeatRoundtrip?(sample: RemoteSocketRoundtripSample): void;
  onResyncRequired?(info: { epoch: string; seq: number }): void;
  onUnauthorized?(): void;
  onError?(error: unknown): void;
}

const knownEventTypes = new Set<string>(M3.WsEventPayload.options.map(option => option.shape.type.value));

export class RemoteSocketCoordinator {
  private cursor: { epoch: string; seq: number } | null = null;
  private started = false;
  private stopped = false;
  private attempt?: AbortController;
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly backoff: RemoteSocketReconnectPolicy;
  private readonly health = new RemoteSocketHealthMonitor<WebSocket>({
    isCurrent: (socket) => this.socket === socket,
    isOpen: (socket) => socket.readyState === 1,
    send: (socket, payload) => socket.send(payload),
    onDead: () => this.retry(),
    onPong: (sample) => this.handlers.onHeartbeatRoundtrip?.(sample),
  });
  private readonly resume = () => {
    // Resume a pending retry, without interrupting an in-flight snapshot.
    if (!this.started || this.stopped || this.attempt) return;
    clearTimeout(this.timer);
    void this.connect();
  };

  constructor(
    private readonly client: RemoteSocketClient,
    private readonly handlers: RemoteSocketHandlers,
    private readonly options?: { readonly isLocal?: boolean; readonly reconnectBaseMs?: number; readonly reconnectMaxMs?: number },
  ) {
    this.backoff = new RemoteSocketReconnectPolicy(
      options?.reconnectBaseMs !== undefined && options?.reconnectMaxMs !== undefined
        ? { baseMs: options.reconnectBaseMs, maxMs: options.reconnectMaxMs }
        : undefined,
    );
  }

  get lastSeenSeq() {
    return this.cursor?.seq ?? 0;
  }

  get epoch() {
    return this.cursor?.epoch ?? null;
  }

  start(initialSnapshot?: KernelSnapshot) {
    if (this.started || this.stopped) return;
    this.started = true;
    globalThis.addEventListener?.("online", this.resume);
    this.handlers.onStatusChange?.("reconnecting");
    void this.connect(initialSnapshot);
  }

  private clearAttempt() {
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    this.health.reset();
    this.attempt?.abort();
    this.attempt = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private retry() {
    this.clearAttempt();
    if (this.stopped) return;
    const isOffline =
      !this.options?.isLocal && typeof navigator !== "undefined" && navigator.onLine === false;
    this.handlers.onStatusChange?.(isOffline ? "offline" : "reconnecting");
    if (!isOffline) this.timer = setTimeout(() => void this.connect(), this.backoff.nextDelay());
  }

  private unauthorized() {
    this.dispose();
    this.handlers.onStatusChange?.("unauthorized");
    this.handlers.onUnauthorized?.();
  }

  private async connect(initialSnapshot?: KernelSnapshot) {
    if (this.stopped || this.attempt) return;
    if (!this.options?.isLocal && typeof navigator !== "undefined" && navigator.onLine === false) {
      this.handlers.onStatusChange?.("offline");
      return;
    }
    const attempt = new AbortController();
    this.attempt = attempt;
    this.timer = setTimeout(() => this.retry(), this.cursor ? policy.connectTimeoutMs : policy.snapshotTimeoutMs);
    try {
      if (!this.cursor) {
        const snapshot = initialSnapshot ?? await this.client.snapshot(attempt.signal);
        if (attempt.signal.aborted) return;
        this.handlers.onSnapshot(snapshot);
        if (attempt.signal.aborted) return;
        this.cursor = { epoch: snapshot.epoch, seq: snapshot.seq };
        // A completed snapshot survives ticket/handshake retries. Do not download
        // it again unless the server or a sequence gap explicitly requires resync.
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.retry(), policy.connectTimeoutMs);
      }
      attempt.signal.throwIfAborted();
      const socket = await this.client.openSocket(
        this.cursor.epoch,
        this.cursor.seq,
        attempt.signal,
      );
      if (attempt.signal.aborted) {
        socket.close();
        return;
      }
      this.socket = socket;
      socket.onopen = () => {
        if (this.socket !== socket) return;
        clearTimeout(this.timer);
        this.handlers.onStatusChange?.("online");
        if (this.socket !== socket) return;
        this.heartbeat = setInterval(() => this.health.probe(socket), policy.healthPingIntervalMs);
      };
      socket.onmessage = ({ data }) => {
        if (this.socket !== socket) return;
        try {
          const raw = JSON.parse(String(data));
          if (raw?.type === "event" && this.cursor && raw.epoch === this.cursor.epoch &&
              Number.isSafeInteger(raw.seq) && typeof raw.event?.type === "string" &&
              !knownEventTypes.has(raw.event.type)) {
            if (raw.seq <= this.cursor.seq) return;
            if (raw.seq === this.cursor.seq + 1) {
              console.warn("Ignoring unknown kernel event type", redactSecrets(raw.event.type).slice(0, 80));
              this.cursor.seq = raw.seq;
              return;
            }
          }
          const message = WsServerMessage.parse(raw);
          // A handshake alone can flap repeatedly; reset backoff after a valid
          // server frame confirms the channel is usable.
          this.backoff.reset();
          if (message.type === "pong") {
            this.health.acceptPong(message.id);
            return;
          }
          this.health.noteActivity();
          if (message.type === "resync-required") {
            this.handlers.onResyncRequired?.({ epoch: message.epoch, seq: message.seq });
            this.cursor = null;
            this.retry();
            return;
          }
          if (message.type === "event" && this.cursor?.epoch === message.epoch) {
            if (message.seq <= this.cursor.seq) return;
            if (message.seq === this.cursor.seq + 1) {
              this.handlers.onEvent(message.event, { epoch: message.epoch, seq: message.seq });
              this.cursor.seq = message.seq;
              return;
            }
          }
        } catch (err) {
          // Invalid frames or a failed consumer invalidate the local projection; notify observers explicitly.
          this.handlers.onError?.(err);
        }
        this.cursor = null;
        this.retry();
      };
      // Both native browser and Node WebSockets dispatch close after a connection error.
      socket.onclose = ({ code, reason }) => {
        if (this.socket !== socket) return;
        if (isUnauthorizedRemoteSocketClose(code, reason)) this.unauthorized();
        else this.retry();
      };
    } catch (error) {
      if (attempt.signal.aborted) return;
      if (error instanceof RemoteHttpError && [401, 403].includes(error.status)) {
        this.unauthorized();
      } else {
        this.retry();
      }
    }
  }

  dispose() {
    this.stopped = true;
    globalThis.removeEventListener?.("online", this.resume);
    this.clearAttempt();
  }
}
