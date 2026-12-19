import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { readLocalCallerToken } from "../../infra/localCallerToken";
import {
  BROWSER_CAPABILITIES_VERSION,
  BrowserActRequestSchema,
  BrowserCookieImportRequestSchema,
  BrowserInspectRequestSchema,
  BrowserWsCancelPayloadSchema,
  BrowserWsServerMessageSchema,
  BrowserWsStopPayloadSchema,
  BrowserWsTakeoverPayloadSchema,
  type BrowserControlMode,
  type BrowserPanelState,
  type BrowserWsClientMessage,
} from "../../shared/contracts/browser";

export interface BrowserRelaySocket {
  readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface BrowserRelayTarget {
  getState: () => BrowserPanelState;
  inspect: (req?: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  act: (req: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  switchSpace: (spaceId: string) => Promise<BrowserPanelState>;
  createSpace: (name: string) => Promise<BrowserPanelState>;
  renameSpace: (spaceId: string, name: string) => Promise<BrowserPanelState>;
  clearSpace: (spaceId: string) => Promise<BrowserPanelState>;
  setControlMode: (
    mode: BrowserControlMode,
    reason?: string,
    spaceId?: string,
  ) => Promise<BrowserPanelState> | BrowserPanelState;
  stopSpace?: (spaceId?: string, reason?: string) => Promise<BrowserPanelState>;
  stopAllSpaces?: (reason?: string) => Promise<BrowserPanelState>;
  importCookies: (req: unknown) => Promise<unknown>;
}

export interface BrowserWsClientOptions {
  dataDir: string;
  defaultOrigin: string;
  target: BrowserRelayTarget;
  clientId?: string;
  fetchImpl?: typeof fetch;
  createSocket?: (url: string) => BrowserRelaySocket;
  onConnectionChange?: (connected: boolean) => void;
}

const MAX_WS_FRAME_BYTES = 512 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackOrigin(rawOrigin: string): boolean {
  try {
    const parsed = new URL(rawOrigin);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function clampString(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== "string" || value.length <= maxChars) return value;
  return maxChars > 3 ? `${value.slice(0, maxChars - 3)}...` : value.slice(0, maxChars);
}

function stripStateForWire(state: BrowserPanelState, maxFieldChars?: number): BrowserPanelState {
  const base: BrowserPanelState = state.snapshotDataUrl ? { ...state, snapshotDataUrl: null } : { ...state };
  if (maxFieldChars === undefined) return base;
  return {
    ...base,
    url: clampString(base.url, maxFieldChars) ?? "",
    title: clampString(base.title, Math.min(maxFieldChars, 256)) ?? "",
    humanRequired: base.humanRequired
      ? {
          reason: base.humanRequired.reason,
          detail: clampString(base.humanRequired.detail, Math.min(maxFieldChars, 256)) ?? "",
        }
      : base.humanRequired,
    spaces: base.spaces.map((sp) => ({
      ...sp,
      currentUrl: clampString(sp.currentUrl, maxFieldChars),
      title: clampString(sp.title, Math.min(maxFieldChars, 256)),
      humanRequired: sp.humanRequired
        ? {
            reason: sp.humanRequired.reason,
            detail: clampString(sp.humanRequired.detail, Math.min(maxFieldChars, 256)) ?? "",
          }
        : sp.humanRequired,
      activity: sp.activity
        ? {
            ...sp.activity,
            summary: clampString(sp.activity.summary, Math.min(maxFieldChars, 128)),
          }
        : sp.activity,
    })),
  };
}

export function serializeBoundedWsStateFrame(
  frame: Extract<BrowserWsClientMessage, { type: "browser:register" | "browser:state" }>,
  maxBytes = MAX_WS_FRAME_BYTES,
): string {
  const initialState = frame.state ? stripStateForWire(frame.state) : undefined;
  const initial = JSON.stringify(initialState ? { ...frame, state: initialState } : frame);
  if (Buffer.byteLength(initial, "utf8") <= maxBytes) return initial;

  for (const limit of [2048, 512, 160, 64]) {
    if (!frame.state) break;
    const candidate = JSON.stringify({ ...frame, state: stripStateForWire(frame.state, limit) });
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }

  if (frame.type === "browser:register") {
    return JSON.stringify({
      type: "browser:register",
      clientId: frame.clientId,
      platform: frame.platform,
      label: frame.label,
      capabilitiesVersion: frame.capabilitiesVersion,
    });
  }
  return JSON.stringify({
    ...frame,
    state: stripStateForWire({ ...frame.state, spaces: frame.state.spaces.slice(0, 16) }, 64),
  });
}

function resolvePersistentClientId(dataDir: string, explicitId?: string): string {
  if (explicitId?.trim()) return explicitId.trim();
  const cleanHost = hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "host";
  const filePath = join(dataDir, "browser", "client-id.txt");
  try {
    const existing = readFileSync(filePath, "utf8").trim();
    if (existing && /^[a-zA-Z0-9._:-]{4,120}$/.test(existing)) return existing;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[browser-ws] failed to read persisted clientId:", err);
    }
  }
  const digest = createHash("sha256")
    .update(`${dataDir}:${process.platform}:${cleanHost}`)
    .digest("hex")
    .slice(0, 10);
  const generated = `desktop-${process.platform}-${cleanHost}-${digest}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, `${generated}\n`, { mode: 0o600 });
  } catch (err) {
    console.warn("[browser-ws] failed to persist clientId:", err);
  }
  return generated;
}

function trimSnapshotObject(
  obj: Record<string, unknown>,
  opts: { stripScreenshots: boolean; maxElements?: number; maxTextChars?: number },
): boolean {
  let strippedScreenshot = false;
  if (opts.stripScreenshots) {
    if (typeof obj.screenshotDataUrl === "string" && obj.screenshotDataUrl.length > 0) {
      delete obj.screenshotDataUrl;
      obj.truncatedDom = true;
      obj.truncatedScreenshot = true;
      strippedScreenshot = true;
    } else if ("screenshotDataUrl" in obj) {
      delete obj.screenshotDataUrl;
    }
    if ("snapshotDataUrl" in obj) obj.snapshotDataUrl = null;
  }
  if (opts.maxElements !== undefined) {
    for (const key of ["elements", "added", "changed"] as const) {
      if (Array.isArray(obj[key]) && (obj[key] as unknown[]).length > opts.maxElements) {
        obj[key] = (obj[key] as unknown[]).slice(0, opts.maxElements);
        obj.truncatedDom = true;
      }
    }
  }
  if (opts.maxTextChars !== undefined) {
    if (typeof obj.textExcerpt === "string" && obj.textExcerpt.length > opts.maxTextChars) {
      obj.textExcerpt = opts.maxTextChars > 3 ? `${obj.textExcerpt.slice(0, opts.maxTextChars - 3)}...` : "";
      obj.truncatedDom = true;
    }
  }
  return strippedScreenshot;
}

function degradeResultPayload(
  rawResult: unknown,
  opts: { stripScreenshots: boolean; maxElements?: number; maxTextChars?: number },
): unknown {
  if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) return rawResult;
  const clone = structuredClone(rawResult) as Record<string, unknown>;
  let strippedAnyShot = trimSnapshotObject(clone, opts);
  if (clone.snapshot && typeof clone.snapshot === "object" && !Array.isArray(clone.snapshot)) {
    const snap = clone.snapshot as Record<string, unknown>;
    if (trimSnapshotObject(snap, opts)) strippedAnyShot = true;
    if (snap.truncatedDom) clone.truncatedDom = true;
    if (snap.truncatedScreenshot) clone.truncatedScreenshot = true;
  }
  if (Array.isArray(clone.tasks)) {
    for (const task of clone.tasks) {
      if (!task || typeof task !== "object" || Array.isArray(task)) continue;
      const tRec = task as Record<string, unknown>;
      if (tRec.snapshot && typeof tRec.snapshot === "object" && !Array.isArray(tRec.snapshot)) {
        const snap = tRec.snapshot as Record<string, unknown>;
        if (trimSnapshotObject(snap, opts)) strippedAnyShot = true;
        if (snap.truncatedDom) clone.truncatedDom = true;
        if (snap.truncatedScreenshot) clone.truncatedScreenshot = true;
      }
      if (opts.maxTextChars !== undefined && Array.isArray(tRec.receipts)) {
        for (const receipt of tRec.receipts) {
          if (receipt && typeof receipt === "object" && typeof (receipt as Record<string, unknown>).extractedText === "string") {
            const text = (receipt as Record<string, unknown>).extractedText as string;
            if (text.length > opts.maxTextChars) {
              (receipt as Record<string, unknown>).extractedText =
                opts.maxTextChars > 3 ? `${text.slice(0, opts.maxTextChars - 3)}...` : "";
              clone.truncatedDom = true;
            }
          }
        }
      }
    }
  }
  if (opts.maxTextChars !== undefined && Array.isArray(clone.receipts)) {
    for (const receipt of clone.receipts) {
      if (receipt && typeof receipt === "object" && typeof (receipt as Record<string, unknown>).extractedText === "string") {
        const text = (receipt as Record<string, unknown>).extractedText as string;
        if (text.length > opts.maxTextChars) {
          (receipt as Record<string, unknown>).extractedText =
            opts.maxTextChars > 3 ? `${text.slice(0, opts.maxTextChars - 3)}...` : "";
          clone.truncatedDom = true;
        }
      }
    }
  }
  if (strippedAnyShot) {
    clone.truncatedDom = true;
    clone.truncatedScreenshot = true;
  }
  return clone;
}

export function serializeBoundedWsResponse(
  frame: Extract<BrowserWsClientMessage, { type: "browser:response" }>,
  maxBytes = MAX_WS_FRAME_BYTES,
): string {
  const initial = JSON.stringify(frame);
  if (Buffer.byteLength(initial, "utf8") <= maxBytes) return initial;

  const stages: Array<{ stripScreenshots: boolean; maxElements?: number; maxTextChars?: number }> = [
    { stripScreenshots: true },
    { stripScreenshots: true, maxElements: 80 },
    { stripScreenshots: true, maxElements: 40, maxTextChars: 1500 },
    { stripScreenshots: true, maxElements: 15, maxTextChars: 500 },
    { stripScreenshots: true, maxElements: 0, maxTextChars: 200 },
    { stripScreenshots: true, maxElements: 0, maxTextChars: 0 },
  ];

  for (const stage of stages) {
    const candidate = JSON.stringify({
      ...frame,
      result: degradeResultPayload(frame.result, stage),
    });
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }

  return JSON.stringify({
    type: "browser:response",
    requestId: frame.requestId,
    ok: false,
    error: "WS_RESPONSE_TOO_LARGE: 浏览器响应超过 512 KiB 帧体积上限",
  });
}

export class BrowserWsClient {
  private readonly clientId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly createSocket: (url: string) => BrowserRelaySocket;
  private readonly inFlightRequests = new Map<string, { socket: BrowserRelaySocket; controller: AbortController }>();
  private origin: string;
  private explicitToken?: string;
  private socket: BrowserRelaySocket | null = null;
  private connGen = 0;
  private connected = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private retryAttempt = 0;

  constructor(private readonly opts: BrowserWsClientOptions) {
    this.clientId = resolvePersistentClientId(opts.dataDir, opts.clientId);
    this.origin = opts.defaultOrigin.trim().replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.createSocket =
      opts.createSocket ??
      ((url: string) => {
        const WsCtor = globalThis.WebSocket as unknown as new (u: string) => BrowserRelaySocket;
        if (typeof WsCtor !== "function") {
          throw new Error("Global WebSocket is unavailable in this runtime");
        }
        return new WsCtor(url);
      });
  }

  getClientId(): string {
    return this.clientId;
  }

  isConnected(): boolean {
    return this.connected && this.socket?.readyState === 1;
  }

  async connect(overrides?: {
    origin?: string;
    token?: string;
  }): Promise<{ ok: boolean; connected: boolean; clientId: string; error?: string }> {
    const prevOrigin = this.origin;
    const prevToken = this.explicitToken;
    if (overrides !== undefined) {
      if (overrides.origin?.trim()) {
        this.origin = overrides.origin.trim().replace(/\/+$/, "");
      }
      this.explicitToken = overrides.token?.trim() || undefined;
    }

    if (
      this.isConnected() &&
      this.origin === prevOrigin &&
      this.explicitToken === prevToken &&
      !overrides?.origin &&
      !overrides?.token
    ) {
      return { ok: true, connected: true, clientId: this.clientId };
    }

    this.stopped = false;
    this.connGen += 1;
    this.clearTimers();
    if (this.socket) {
      const prev = this.socket;
      this.socket = null;
      this.cancelSocketRequests(prev, "socket_rebound");
      this.safeCloseSocket(prev, "previous socket");
    }

    const result = await this.openOnce();
    if (!result.connected && !this.stopped && result.connGen === this.connGen) {
      this.scheduleReconnect(result.connGen);
    }
    return {
      ok: result.ok,
      connected: result.connected,
      clientId: result.clientId,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  pushState(state: BrowserPanelState): void {
    this.sendFrame({
      type: "browser:state",
      clientId: this.clientId,
      state: stripStateForWire(state),
    });
  }

  stop(): void {
    this.stopped = true;
    this.connGen += 1;
    this.clearTimers();
    this.setConnected(false);
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      this.cancelSocketRequests(sock, "client_stopped");
      this.safeCloseSocket(sock, "stop");
    }
  }

  private safeCloseSocket(sock: BrowserRelaySocket, reason: string): void {
    try {
      sock.close();
    } catch (err) {
      console.warn(`[browser-ws] close socket (${reason}) failed:`, err);
    }
  }

  private cancelSocketRequests(sock: BrowserRelaySocket, reason: string): void {
    for (const [reqId, entry] of this.inFlightRequests) {
      if (entry.socket !== sock) continue;
      if (!entry.controller.signal.aborted) entry.controller.abort(new Error(reason));
      this.inFlightRequests.delete(reqId);
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    this.opts.onConnectionChange?.(next);
  }

  private sendFrame(
    frame: BrowserWsClientMessage | { type: "ping"; id: string },
    targetSocket?: BrowserRelaySocket,
  ): void {
    const sock = targetSocket ?? this.socket;
    if (!sock || sock !== this.socket || sock.readyState !== 1) return;
    try {
      const serialized =
        frame.type === "browser:response"
          ? serializeBoundedWsResponse(frame)
          : frame.type === "browser:register" || frame.type === "browser:state"
            ? serializeBoundedWsStateFrame(frame)
            : JSON.stringify(frame);
      sock.send(serialized);
    } catch (err) {
      console.warn("[browser-ws] send frame skipped on closing socket:", err);
    }
  }

  private resolveTokenForOrigin(targetOrigin: string, explicitToken?: string): string | undefined {
    if (explicitToken) return explicitToken;
    // Never leak local desktop caller token to non-loopback remote origins (R2-B05).
    if (!isLoopbackOrigin(targetOrigin)) return undefined;
    try {
      return readLocalCallerToken(this.opts.dataDir, "desktop") ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchWsTicket(targetOrigin: string, token?: string): Promise<string> {
    const ticketUrl = `${targetOrigin}/api/ws-ticket`;
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await this.fetchImpl(ticketUrl, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      throw new Error(`获取 WS ticket 失败 (${res.status})`);
    }
    const body = (await res.json()) as { ticket?: unknown };
    if (typeof body.ticket !== "string" || !body.ticket) {
      throw new Error("Kernel 未返回有效的 WS ticket");
    }
    return body.ticket;
  }

  private async openOnce(): Promise<{
    ok: boolean;
    connected: boolean;
    clientId: string;
    connGen: number;
    error?: string;
  }> {
    // Snapshot connection parameters & bump generation BEFORE any async await (B10 / N08 / R2-10).
    const gen = ++this.connGen;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const snapOrigin = this.origin;
    const snapToken = this.resolveTokenForOrigin(snapOrigin, this.explicitToken);
    try {
      const ticket = await this.fetchWsTicket(snapOrigin, snapToken);
      if (this.stopped || this.connGen !== gen) {
        return { ok: false, connected: false, clientId: this.clientId, connGen: gen, error: "Connection superseded" };
      }

      const wsUrl = new URL("/ws", snapOrigin);
      wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
      wsUrl.search = new URLSearchParams({
        ticket,
        epoch: "",
        lastSeenSeq: "0",
      }).toString();

      const sock = this.createSocket(wsUrl.href);
      if (this.stopped || this.connGen !== gen) {
        this.safeCloseSocket(sock, "superseded before bind");
        return { ok: false, connected: false, clientId: this.clientId, connGen: gen, error: "Connection superseded" };
      }
      this.socket = sock;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.clearTimers();
          if (this.socket === sock) this.socket = null;
          this.safeCloseSocket(sock, "handshake timeout");
          reject(new Error("WS 连接超时"));
        }, 5000);

        sock.onopen = () => {
          if (this.stopped || this.connGen !== gen || this.socket !== sock) {
            this.safeCloseSocket(sock, "stale onopen");
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              reject(new Error("Connection superseded"));
            }
            return;
          }
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            resolve();
          }
          this.retryAttempt = 0;
          this.setConnected(true);
          this.sendFrame(
            {
              type: "browser:register",
              clientId: this.clientId,
              platform: process.platform,
              label: `${process.platform} Desktop Browser`,
              capabilitiesVersion: BROWSER_CAPABILITIES_VERSION,
              state: stripStateForWire(this.opts.target.getState()),
            },
            sock,
          );
          if (this.pingTimer) clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (this.connGen !== gen || this.socket !== sock) {
              this.clearTimers();
              return;
            }
            this.sendFrame({ type: "ping", id: randomUUID().slice(0, 8) }, sock);
          }, 25000);
        };

        sock.onmessage = (ev) => {
          if (this.stopped || this.connGen !== gen || this.socket !== sock) return;
          void this.handleMessage(sock, ev.data);
        };

        sock.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            if (this.socket === sock) this.socket = null;
            this.safeCloseSocket(sock, "handshake error");
            reject(new Error("WS 连接错误"));
          }
        };

        sock.onclose = () => {
          this.cancelSocketRequests(sock, "socket_closed");
          if (this.connGen !== gen || this.socket !== sock) return;
          this.clearTimers();
          this.socket = null;
          this.setConnected(false);
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(new Error("WS 连接已关闭"));
          } else if (!this.stopped) {
            this.scheduleReconnect(gen);
          }
        };
      });

      return { ok: true, connected: true, clientId: this.clientId, connGen: gen };
    } catch (err) {
      if (this.connGen === gen) this.setConnected(false);
      return {
        ok: false,
        connected: false,
        clientId: this.clientId,
        connGen: gen,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private scheduleReconnect(expectedGen: number): void {
    // R2-10: Superseded generations must never arm reconnect timers or disrupt the active generation.
    if (this.stopped || expectedGen !== this.connGen || this.reconnectTimer) return;
    const delayMs = Math.min(15000, 1000 * Math.pow(2, Math.min(4, this.retryAttempt)));
    this.retryAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped || expectedGen !== this.connGen) return;
      void this.openOnce().then((res) => {
        if (!res.connected && !this.stopped && res.connGen === this.connGen) {
          this.scheduleReconnect(res.connGen);
        }
      });
    }, delayMs);
  }

  private async handleMessage(sock: BrowserRelaySocket, rawData: unknown): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(typeof rawData === "string" ? rawData : String(rawData));
    } catch {
      return;
    }

    const msg = BrowserWsServerMessageSchema.safeParse(parsedJson);
    if (!msg.success) return;

    const { requestId, action, payload } = msg.data;

    if (action === "cancel") {
      const parsedCancel = BrowserWsCancelPayloadSchema.safeParse(payload ?? {});
      if (parsedCancel.success) {
        const entry = this.inFlightRequests.get(parsedCancel.data.targetRequestId);
        if (entry && entry.socket === sock && !entry.controller.signal.aborted) {
          entry.controller.abort(new Error("RELAY_CANCELLED"));
        }
        this.sendFrame(
          {
            type: "browser:response",
            requestId,
            ok: true,
            result: { cancelled: Boolean(entry), targetRequestId: parsedCancel.data.targetRequestId },
          },
          sock,
        );
      }
      return;
    }

    const controller = new AbortController();
    this.inFlightRequests.set(requestId, { socket: sock, controller });

    try {
      let result: unknown;
      if (action === "inspect") {
        const req = BrowserInspectRequestSchema.parse(payload ?? {});
        result = await this.opts.target.inspect(req, { signal: controller.signal });
      } else if (action === "act") {
        const req = BrowserActRequestSchema.parse(payload ?? {});
        result = await this.opts.target.act(req, { signal: controller.signal });
      } else if (action === "spaces") {
        const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        if (p.op === "switch" && typeof p.spaceId === "string") {
          result = stripStateForWire(await this.opts.target.switchSpace(p.spaceId));
        } else if (p.op === "create" && typeof p.name === "string") {
          result = stripStateForWire(await this.opts.target.createSpace(p.name));
        } else if (p.op === "rename" && typeof p.spaceId === "string" && typeof p.name === "string") {
          result = stripStateForWire(await this.opts.target.renameSpace(p.spaceId, p.name));
        } else if (p.op === "clear" && typeof p.spaceId === "string") {
          result = stripStateForWire(await this.opts.target.clearSpace(p.spaceId));
        } else {
          const state = stripStateForWire(this.opts.target.getState());
          result = { activeSpaceId: state.activeSpaceId, spaces: state.spaces };
        }
      } else if (action === "takeover") {
        const p = BrowserWsTakeoverPayloadSchema.parse(payload ?? {});
        if (p.stopAll === true && this.opts.target.stopAllSpaces) {
          result = stripStateForWire(await this.opts.target.stopAllSpaces(p.reason));
        } else {
          result = stripStateForWire(await this.opts.target.setControlMode(p.mode, p.reason, p.spaceId));
        }
      } else if (action === "stop") {
        const p = BrowserWsStopPayloadSchema.parse(payload ?? {});
        if (p.all === true && this.opts.target.stopAllSpaces) {
          result = stripStateForWire(await this.opts.target.stopAllSpaces(p.reason));
        } else if (this.opts.target.stopSpace) {
          result = stripStateForWire(await this.opts.target.stopSpace(p.spaceId, p.reason));
        } else {
          result = stripStateForWire(await this.opts.target.setControlMode("human", p.reason, p.spaceId));
        }
      } else if (action === "import_cookies") {
        const req = BrowserCookieImportRequestSchema.parse(payload ?? {});
        result = await this.opts.target.importCookies(req);
      }

      if (this.socket !== sock || sock.readyState !== 1) return;
      this.sendFrame({ type: "browser:response", requestId, ok: true, result }, sock);
    } catch (err) {
      if (this.socket !== sock || sock.readyState !== 1) return;
      this.sendFrame(
        { type: "browser:response", requestId, ok: false, error: err instanceof Error ? err.message : String(err) },
        sock,
      );
    } finally {
      const current = this.inFlightRequests.get(requestId);
      if (current?.controller === controller) this.inFlightRequests.delete(requestId);
    }
  }
}
