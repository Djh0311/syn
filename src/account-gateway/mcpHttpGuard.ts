// HTTP transports for remote MCP services: the streamable-HTTP transport
// (POST with JSON or incremental SSE replies plus Mcp-Session-Id) and the
// legacy GET-endpoint SSE transport. Credentials come only from McpVault /
// McpOAuthManager, credentialed fetches never follow redirects, and upstream
// replies are id-translated and sanitized before they reach callers.
import { createHash } from "node:crypto";
import { redactSecrets } from "../shared/redaction";
import type { Row } from "../infra/gateway/storage";
import type { McpVault } from "./mcpVault";
import { McpOAuthManager, safeMcpUrl } from "./mcpOAuth";

export class McpAuthRequiredError extends Error {
  readonly code = "MCP_AUTH_REQUIRED";
  constructor(readonly serviceId: string) {
    super("MCP authorization required");
    this.name = "McpAuthRequiredError";
  }
}
class TransportLost extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "TransportLost";
    if (status !== undefined) this.status = status;
  }
}

const MAX_SAME_ORIGIN_REDIRECTS = 5;
const LEGACY_SSE_IDLE_MS = 120_000;

const PROTOCOL_VERSION = "2025-03-26";
const CAP = 8 * 1024 * 1024;
const COOLDOWN_MS = 2500;
const initFrame = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "syn-account-gateway", version: "1" },
  },
};
// Routing and framing headers are never taken from sealed configuration.
const UNSAFE_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "expect",
  "via",
  "forwarded",
]);

class SseParser {
  private buf = "";
  push(chunk: string, maxFrame?: number): { event: string; data: string }[] {
    this.buf += chunk;
    const out: { event: string; data: string }[] = [];
    for (;;) {
      const match = /\r\n\r\n|\n\n|\r\r/.exec(this.buf);
      if (maxFrame !== undefined && (match?.index ?? this.buf.length) > maxFrame)
        throw Error("MCP reply too large");
      if (!match) return out;
      const block = this.buf.slice(0, match.index);
      this.buf = this.buf.slice(match.index + match[0].length);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split(/\r\n|\r|\n/)) {
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
  }
}
type Pending = {
  resolve: (r: Row) => void;
  reject: (e: Error) => void;
  reply?: Row;
  postAck?: boolean;
};

type EndpointWait = { resolve: () => void; reject: (e: Error) => void };

export class HttpMcpGuard {
  private readonly url: URL;
  private sessionId?: string;
  private boundAuthKey?: string;
  private protocolVersion = PROTOCOL_VERSION;
  private handshake?: Promise<Row>;
  private disposed = false;
  private ready = false;
  private authNeeded = false;
  private retryAt = 0;
  private generation = 0;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private controls = new Set<AbortController>();
  private legacyEndpoint?: string;
  private legacyOpen?: Promise<void>;
  private legacyReader?: ReadableStreamDefaultReader<Uint8Array>;
  private endpointWait?: EndpointWait;
  constructor(
    private serviceId: string,
    rawUrl: string,
    private transport: "http" | "sse",
    private vault: McpVault,
    private oauth: McpOAuthManager,
    private fetcher: typeof fetch = fetch,
    private initMs = 180000,
    private requestMs = 90000,
  ) {
    this.url = safeMcpUrl(rawUrl);
  }
  get running() {
    return this.ready;
  }
  get needsAuth() {
    return this.authNeeded;
  }
  private reason(ctl: AbortController): Error {
    return ctl.signal.reason instanceof Error
      ? ctl.signal.reason
      : new TransportLost("MCP transport unavailable");
  }
  // Hard per-frame deadline: even a fetch that ignores the signal loses the
  // race once the controller aborts.
  private frameSignal(ms: number) {
    const ctl = new AbortController();
    this.controls.add(ctl);
    const timer = setTimeout(() => ctl.abort(Error("MCP deadline exceeded")), ms);
    return {
      ctl,
      done: () => {
        clearTimeout(timer);
        this.controls.delete(ctl);
      },
    };
  }
  private race<T>(ctl: AbortController, task: Promise<T>): Promise<T> {
    if (ctl.signal.aborted) return Promise.reject(this.reason(ctl));
    return Promise.race([
      task,
      new Promise<never>((_, reject) =>
        ctl.signal.addEventListener("abort", () => reject(this.reason(ctl)), {
          once: true,
        }),
      ),
    ]);
  }
  private async fetchWithin(
    ctl: AbortController,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    let currentUrl = safeMcpUrl(url);
    for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop++) {
      const res = await this.race(
        ctl,
        Promise.resolve(
          this.fetcher(currentUrl.href, { ...init, redirect: "manual", signal: ctl.signal }),
        ),
      );
      if (res.status !== 307 && res.status !== 308) {
        if (res.status >= 300 && res.status < 400) {
          void res.body?.cancel().catch(() => {});
          throw new TransportLost(`MCP HTTP ${res.status} redirect blocked`, res.status);
        }
        return res;
      }
      const location = res.headers.get("location");
      void res.body?.cancel().catch(() => {});
      if (!location || hop === MAX_SAME_ORIGIN_REDIRECTS) {
        throw new TransportLost(`MCP HTTP ${res.status} redirect failed`, res.status);
      }
      let nextUrl: URL;
      try {
        nextUrl = safeMcpUrl(new URL(location, currentUrl).href);
      } catch {
        throw new TransportLost(`MCP HTTP ${res.status} invalid redirect target`, res.status);
      }
      if (nextUrl.origin !== currentUrl.origin) {
        throw new TransportLost(`MCP HTTP ${res.status} cross-origin redirect blocked`, res.status);
      }
      currentUrl = nextUrl;
    }
    throw new TransportLost("MCP redirect limit exceeded");
  }
  private async readHttpFailureDetail(ctl: AbortController, res: Response): Promise<string> {
    let detail = "";
    try {
      const reader = res.body?.getReader();
      if (reader) {
        try {
          const { done, value } = await this.race(ctl, reader.read());
          if (!done && value?.length) {
            detail = new TextDecoder().decode(value.slice(0, 512));
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
    } catch {
      /* ignore diagnostic body read failures */
    }
    const clean = detail ? this.vault.redact(redactSecrets(detail), this.serviceId).replace(/\s+/g, " ").trim().slice(0, 180) : "";
    return clean ? `MCP HTTP ${res.status}: ${clean}` : `MCP HTTP ${res.status}`;
  }
  private async authHeaders() {
    const entry = this.vault.get(this.serviceId) ?? {};
    const headers: Record<string, string> = {};
    const fingerprintParts: Array<[string, string]> = [];
    for (const [name, value] of Object.entries(entry.headers ?? {})) {
      if (typeof value !== "string") continue;
      const lower = name.trim().toLowerCase();
      if (UNSAFE_HEADERS.has(lower))
        throw Error("MCP header not allowed");
      if (lower === "mcp-session-id") continue;
      if (lower === "authorization") {
        headers["authorization"] = value;
      } else {
        headers[name] = value;
      }
      fingerprintParts.push([lower, value]);
    }
    // A real OAuth bearer always wins over a sealed Authorization header.
    const token = await this.oauth.getValidAccessToken(
      this.serviceId,
      this.url.href,
    );
    if (token) headers["authorization"] = "Bearer " + token;
    fingerprintParts.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const authKey = createHash("sha256")
      .update(JSON.stringify({ token: token ?? "", headers: fingerprintParts }))
      .digest("hex");
    return { headers, token, authKey };
  }
  // One 401 retry: reuse a token someone else already rotated in, otherwise
  // run the single-flight refresh once and retry exactly once.
  private async withAuthRetry(
    gen: number,
    send: (headers: Record<string, string>) => Promise<Response>,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const { headers, token, authKey } = await this.authHeaders();
      if (this.boundAuthKey !== undefined && this.boundAuthKey !== authKey && gen === this.generation) {
        this.sessionId = undefined;
      }
      this.boundAuthKey = authKey;
      const res = await send(headers);
      if (res.status === 401 && attempt > 0) {
        void res.body?.cancel().catch(() => {});
        throw new McpAuthRequiredError(this.serviceId);
      }
      if (res.status !== 401) {
        if (gen !== this.generation) {
          void res.body?.cancel().catch(() => {});
          throw new TransportLost("MCP disconnected");
        }
        return res;
      }
      const current = this.vault.get(this.serviceId)?.accessToken;
      const fresh =
        current && current !== token
          ? current
          : await this.oauth.getValidAccessToken(
              this.serviceId,
              this.url.href,
              true,
            );
      void res.body?.cancel().catch(() => {});
      if (!fresh) throw new McpAuthRequiredError(this.serviceId);
      if (fresh !== token && gen === this.generation) {
        this.sessionId = undefined;
        this.boundAuthKey = undefined;
      }
    }
  }
  private async readBody(ctl: AbortController, res: Response): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) throw new TransportLost("MCP transport unavailable");
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await this.race(ctl, reader.read());
        if (done) break;
        size += value.length;
        if (size > CAP) throw Error("MCP reply too large");
        text += decoder.decode(value, { stream: true });
      }
      return text;
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* Stream teardown is best effort. */
      }
    }
  }
  // Incremental SSE: multiple events per chunk, CRLF, multiline data; stops as
  // soon as the matching response id arrives without draining the stream.
  private async readSse(
    ctl: AbortController,
    res: Response,
    internal: number | undefined,
  ): Promise<Row> {
    const reader = res.body?.getReader();
    if (!reader) throw new TransportLost("MCP transport unavailable");
    const parser = new SseParser();
    const decoder = new TextDecoder();
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await this.race(ctl, reader.read());
        if (done) break;
        size += value.length;
        if (size > CAP) throw Error("MCP reply too large");
        for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
          let row: Row;
          try {
            row = JSON.parse(ev.data);
          } catch {
            continue;
          }
          if (internal === undefined) return {};
          if (row && typeof row === "object" && row.id === internal) return row;
        }
      }
      throw new TransportLost("MCP stream ended");
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* Stream teardown is best effort. */
      }
    }
  }
  private async post(
    gen: number,
    ctl: AbortController,
    url: string,
    body: string,
    extra: Record<string, string> | (() => Record<string, string>),
  ): Promise<Response> {
    return this.withAuthRetry(gen, (headers) => {
      const resolvedExtra = typeof extra === "function" ? extra() : extra;
      for (const [k, v] of Object.entries(resolvedExtra)) headers[k] = v;
      return this.fetchWithin(ctl, url, {
        method: "POST",
        headers,
        body,
      });
    });
  }
  private async sendStreamable(
    gen: number,
    frame: Row,
    ms: number,
  ): Promise<Row | undefined> {
    const internal = frame.id === undefined ? undefined : ++this.sequence;
    const out = internal === undefined ? frame : { ...frame, id: internal };
    const { ctl, done } = this.frameSignal(ms);
    try {
      const res = await this.post(
        gen,
        ctl,
        this.url.href,
        JSON.stringify(out),
        () => {
          const headers: Record<string, string> = {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": this.protocolVersion,
          };
          if (this.sessionId && gen === this.generation) {
            headers["mcp-session-id"] = this.sessionId;
          }
          return headers;
        },
      );
      const sid = res.headers.get("mcp-session-id");
      if (sid && gen === this.generation) this.sessionId = sid;
      if (res.status === 202 || res.status === 204) {
        void res.body?.cancel().catch(() => {});
        return internal === undefined ? {} : undefined;
      }
      if (!res.ok) {
        const msg = await this.readHttpFailureDetail(ctl, res);
        throw new TransportLost(msg, res.status);
      }
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("application/json")) {
        const row = JSON.parse(await this.readBody(ctl, res));
        return typeof row === "object" && row ? row : undefined;
      }
      if (ct.includes("text/event-stream"))
        return await this.readSse(ctl, res, internal);
      void res.body?.cancel().catch(() => {});
      throw new TransportLost(`MCP unexpected content-type: ${ct || "none"}`, res.status);
    } finally {
      done();
    }
  }
  private async getAuthorized(ctl: AbortController, gen: number): Promise<Response> {
    return this.withAuthRetry(gen, (headers) => {
      headers["accept"] = "text/event-stream";
      return this.fetchWithin(ctl, this.url.href, { method: "GET", headers });
    });
  }
  private async openLegacy(gen: number): Promise<void> {
    const { ctl, done } = this.frameSignal(this.requestMs);
    let wait!: EndpointWait;
    const endpoint = new Promise<void>((resolve, reject) => {
      wait = { resolve, reject };
    });
    this.endpointWait = wait;
    void endpoint.catch(() => undefined);
    try {
      const res = await this.getAuthorized(ctl, gen);
      if (gen !== this.generation || this.disposed) {
        void res.body?.cancel().catch(() => undefined);
        throw new TransportLost("MCP disconnected");
      }
      if (!res.ok) {
        const msg = await this.readHttpFailureDetail(ctl, res);
        throw new TransportLost(msg, res.status);
      }
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        const ct = res.headers.get("content-type") ?? "none";
        void res.body?.cancel().catch(() => {});
        throw new TransportLost(`MCP SSE unexpected content-type: ${ct}`, res.status);
      }
      const pump = this.pumpLegacy(gen, res, wait);
      void pump.catch(() => undefined);
      await this.race(ctl, endpoint);
    } finally {
      done();
      if (this.endpointWait === wait) this.endpointWait = undefined;
    }
  }
  private async pumpLegacy(gen: number, res: Response, wait: EndpointWait) {
    const reader = res.body?.getReader();
    if (!reader || gen !== this.generation || this.disposed) {
      void reader?.cancel().catch(() => undefined);
      wait.reject(new TransportLost(reader ? "MCP disconnected" : "MCP transport unavailable"));
      return;
    }
    this.legacyReader = reader;
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const idleLimitMs = Math.max(this.requestMs, LEGACY_SSE_IDLE_MS);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanEof = false;
    let idleTimedOut = false;
    try {
      for (;;) {
        if (gen !== this.generation || this.disposed) break;
        const idleTimeout = new Promise<never>((_, reject) => {
          idleTimer = setTimeout(() => {
            idleTimedOut = true;
            void reader.cancel().catch(() => undefined);
            reject(new TransportLost("MCP SSE stream idle timeout"));
          }, idleLimitMs);
        });
        const { done, value } = await Promise.race([reader.read(), idleTimeout]).finally(() => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        });
        if (done) {
          cleanEof = true;
          break;
        }
        if (gen !== this.generation || this.disposed) break;
        for (const ev of parser.push(decoder.decode(value, { stream: true }), CAP)) {
          if (gen !== this.generation || this.disposed) break;
          if (ev.event === "endpoint") {
            try {
              // The POST target must stay on the service origin before any
              // sealed header or token may be sent to it.
              const target = safeMcpUrl(new URL(ev.data, this.url).href);
              if (target.origin !== this.url.origin) throw 0;
              if (gen === this.generation && !this.disposed) {
                this.legacyEndpoint = target.href;
                wait.resolve();
              }
            } catch {
              wait.reject(
                new TransportLost("MCP transport unavailable"),
              );
            }
            continue;
          }
          let row: Row;
          try {
            row = JSON.parse(ev.data);
          } catch {
            continue;
          }
          const p = row && typeof row === "object" && this.pending.get(row.id);
          if (p) {
            p.reply = row;
            this.maybeFinish(row.id, p);
          }
        }
      }
    } catch {
      /* Treat any pump failure as a lost stream. */
    } finally {
      wait.reject(new TransportLost("MCP disconnected"));
      if (this.legacyReader === reader) this.legacyReader = undefined;
      if (gen === this.generation && !this.disposed) {
        if ((cleanEof || idleTimedOut) && this.ready && this.pending.size === 0) {
          this.lost();
        } else {
          this.failed();
        }
      } else if (gen === this.generation) {
        this.failPending();
      }
    }
  }
  private maybeFinish(id: number, p: Pending) {
    if (p.postAck && p.reply) {
      this.pending.delete(id);
      p.resolve(p.reply);
    }
  }
  private async sendLegacy(
    gen: number,
    frame: Row,
    ms: number,
  ): Promise<Row | undefined> {
    const opening = (this.legacyOpen ??= this.openLegacy(gen).catch((e) => {
      if (this.legacyOpen === opening) this.legacyOpen = undefined;
      throw e;
    }));
    await opening;
    if (gen !== this.generation || !this.legacyEndpoint)
      throw new TransportLost("MCP disconnected");
    const endpoint = this.legacyEndpoint;
    const internal = frame.id === undefined ? undefined : ++this.sequence;
    const out = internal === undefined ? frame : { ...frame, id: internal };
    let p: Pending | undefined;
    const reply =
      internal === undefined
        ? undefined
        : new Promise<Row>((resolve, reject) => {
            p = { resolve, reject };
          });
    void reply?.catch(() => {});
    if (internal !== undefined) this.pending.set(internal, p!);
    const { ctl, done } = this.frameSignal(ms);
    try {
      const res = await this.post(
        gen,
        ctl,
        endpoint,
        JSON.stringify(out),
        { "content-type": "application/json" },
      );
      if (res.status !== 202 && (res.status < 200 || res.status >= 300)) {
        if (internal !== undefined) this.pending.delete(internal);
        const msg = await this.readHttpFailureDetail(ctl, res);
        throw new TransportLost(msg, res.status);
      }
      void res.body?.cancel().catch(() => {});
      if (internal === undefined) return {};
      p!.postAck = true;
      this.maybeFinish(internal, p!);
      return await this.race(ctl, reply!);
    } finally {
      done();
      if (internal !== undefined && this.pending.get(internal) === p)
        this.pending.delete(internal);
    }
  }
  private failPending() {
    const error = this.disposed
      ? Error("MCP closed")
      : new TransportLost("MCP disconnected");
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }
  // Abort everything tied to the current generation and clear connection
  // state. Delivered requests are never replayed automatically.
  private lost() {
    this.generation++;
    this.ready = false;
    this.handshake = undefined;
    this.sessionId = undefined;
    this.legacyEndpoint = undefined;
    this.legacyOpen = undefined;
    for (const ctl of this.controls)
      ctl.abort(new TransportLost("MCP disconnected"));
    this.failPending();
    try {
      void this.legacyReader?.cancel().catch(() => {});
    } catch {
      /* Stream teardown is best effort. */
    }
    this.legacyReader = undefined;
  }
  private failed() {
    this.retryAt = Date.now() + COOLDOWN_MS;
    this.lost();
  }
  private ensure(gen: number): Promise<Row> {
    const hs = (this.handshake ??= this.initialize(gen).catch((e) => {
      if (this.handshake === hs) this.handshake = undefined;
      throw e;
    }));
    return hs;
  }
  private async initialize(gen: number): Promise<Row> {
    const reply =
      this.transport === "sse"
        ? await this.sendLegacy(gen, { ...initFrame }, this.initMs)
        : await this.sendStreamable(gen, { ...initFrame }, this.initMs);
    if (!reply || reply.error || !reply.result) {
      const errMsg = typeof reply?.error?.message === "string"
        ? `MCP initialize error: ${this.vault.redact(redactSecrets(reply.error.message), this.serviceId).slice(0, 180)}`
        : "MCP initialize failed";
      throw new TransportLost(errMsg);
    }
    if (gen !== this.generation || this.disposed)
      throw new TransportLost("MCP disconnected");
    const negotiated = reply.result.protocolVersion;
    if (typeof negotiated === "string" && /^[\dT:.-]+$/.test(negotiated))
      this.protocolVersion = negotiated;
    const notice = { jsonrpc: "2.0", method: "notifications/initialized" };
    if (this.transport === "sse")
      await this.sendLegacy(gen, notice, this.requestMs);
    else await this.sendStreamable(gen, notice, this.requestMs);
    this.ready = gen === this.generation && !this.disposed;
    return reply;
  }
  async request(frame: Row): Promise<Row> {
    if (this.disposed) throw Error("MCP closed");
    if (Date.now() < this.retryAt) throw Error("MCP cooling down");
    let gen = this.generation;
    if (this.boundAuthKey !== undefined) {
      const { authKey } = await this.authHeaders();
      if (authKey !== this.boundAuthKey) {
        this.boundAuthKey = authKey;
        this.lost();
        gen = this.generation;
      }
    }
    try {
      const hello = await this.ensure(gen);
      if (frame.method === "initialize") {
        this.authNeeded = false;
        return { ...hello, id: frame.id };
      }
      if (frame.method === "notifications/initialized") return {};
      const reply =
        this.transport === "sse"
          ? await this.sendLegacy(gen, frame, this.requestMs)
          : await this.sendStreamable(gen, frame, this.requestMs);
      if (!reply || reply.jsonrpc !== "2.0")
        throw new TransportLost("MCP transport unavailable");
      this.authNeeded = false;
      // F-002: Business MCP tool call & list payloads MUST pass through verbatim.
      return { ...reply, id: frame.id };
    } catch (e) {
      if (e instanceof McpAuthRequiredError) {
        this.authNeeded = true;
        throw e;
      }
      if (e instanceof TransportLost || e instanceof TypeError) {
        this.retryAt = Date.now() + COOLDOWN_MS;
        if (gen === this.generation) {
          if (this.transport === "sse") this.lost();
          else { this.handshake = undefined; this.ready = false; this.sessionId = undefined; }
        }
      }
      throw e instanceof Error ? e : new TransportLost("MCP transport unavailable");
    }
  }
  reconnect(): void {
    this.lost();
    this.retryAt = 0;
    this.authNeeded = false;
  }
  close(): void {
    this.disposed = true;
    this.lost();
  }
}
