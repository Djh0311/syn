import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { CapabilityDefinition } from "../capabilityRegistry";
import {
  BROWSER_CAPABILITIES_VERSION,
  BrowserActRequestSchema,
  BrowserInspectRequestSchema,
  BrowserWsClientMessageSchema,
  computeBrowserActTaskDigest,
  resolveBatchTaskIdempotencyKey,
  resolveSingleTaskIdempotencyKey,
  validateBrowserActRequest,
  type BrowserActRequest,
  type BrowserActResult,
  type BrowserInspectResult,
  type BrowserPanelState,
  type BrowserWsAction as BrowserRelayAction,
  type BrowserWsServerMessage,
} from "../../shared/contracts/browser";
import { BROWSER_ACT_RELAY_TIMEOUT_MS } from "../../shared/remoteClientTimeout";

export interface BrowserRelaySend {
  (ws: WebSocket, frame: BrowserWsServerMessage): void;
}

export interface BrowserRelayClientInfo {
  clientId: string;
  platform?: string;
  label?: string;
  capabilitiesVersion?: number;
  state?: BrowserPanelState;
  connectedAt: string;
  lastSeenAt: string;
}

interface ConnectedClient extends BrowserRelayClientInfo {
  ws: WebSocket;
  send: BrowserRelaySend;
  lastSeenMs: number;
}

interface PendingRelayRequest {
  requestId: string;
  clientId: string;
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

interface IdempotencyTargetEntry {
  clientId: string;
  digest: string;
  expiresAt: number;
}

const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;
const IDEMPOTENCY_TARGET_TTL_MS = 30 * 60_000;
const MAX_IDEMPOTENCY_TARGET_ENTRIES = 4_096;
const MAX_UNCERTAIN_TRANSPORT_ENTRIES = 4_096;
const UNCERTAIN_TRANSPORT_CODES = new Set([
  "BROWSER_CLIENT_DISCONNECTED",
  "BROWSER_RELAY_TIMEOUT",
  "BROWSER_RELAY_ABORTED",
]);

function relayError(message: string, statusCode: number, code: string): Error {
  return Object.assign(new Error(message), { statusCode, code, isolateFault: true });
}

/**
 * Kernel-side WS control relay multiplexing desktop browser control frames over
 * the already-authenticated `/ws` connection (zero new listening ports).
 */
export class BrowserControlRelay {
  private readonly clients = new Map<WebSocket, ConnectedClient>();
  private readonly pending = new Map<string, PendingRelayRequest>();
  private readonly defaultTimeoutMs: number;

  constructor(opts: { defaultTimeoutMs?: number } = {}) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
  }

  /** Lists currently registered desktop browser clients without leaking socket handles. */
  listClients(): BrowserRelayClientInfo[] {
    return [...this.clients.values()]
      .filter((c) => this.isSocketOpen(c.ws))
      .map(({ ws: _ws, send: _send, lastSeenMs: _ms, ...info }) => ({ ...info }));
  }

  /** Handles an inbound WS application frame. Returns true if it was a `browser:*` frame. */
  handleMessage(ws: WebSocket, rawFrame: unknown, send: BrowserRelaySend): boolean {
    if (!rawFrame || typeof rawFrame !== "object") return false;
    const type = (rawFrame as { type?: unknown }).type;
    if (typeof type !== "string" || !type.startsWith("browser:")) return false;

    const parsed = BrowserWsClientMessageSchema.safeParse(rawFrame);
    if (!parsed.success) return true;

    const msg = parsed.data;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (msg.type === "browser:register") {
      // Reject hijacking a clientId currently held by another open socket; replace only stale/closed sockets.
      for (const [existingWs, entry] of this.clients) {
        if (existingWs !== ws && entry.clientId === msg.clientId) {
          if (this.isSocketOpen(existingWs)) return true;
          this.handleDisconnect(existingWs);
        }
      }
      const existing = this.clients.get(ws);
      this.clients.set(ws, {
        ws,
        send,
        clientId: msg.clientId,
        platform: msg.platform ?? existing?.platform,
        label: msg.label ?? existing?.label,
        capabilitiesVersion: msg.capabilitiesVersion ?? existing?.capabilitiesVersion ?? 1,
        state: msg.state ?? existing?.state,
        connectedAt: existing?.connectedAt ?? nowIso,
        lastSeenAt: nowIso,
        lastSeenMs: nowMs,
      });
      return true;
    }

    if (msg.type === "browser:state") {
      const existing = this.clients.get(ws);
      if (!existing || existing.clientId !== msg.clientId) return true;
      existing.send = send;
      existing.state = msg.state;
      existing.lastSeenAt = nowIso;
      existing.lastSeenMs = nowMs;
      return true;
    }

    // msg.type === "browser:response"
    const existing = this.clients.get(ws);
    if (existing) {
      existing.lastSeenAt = nowIso;
      existing.lastSeenMs = nowMs;
    }
    const inflight = this.pending.get(msg.requestId);
    if (!inflight || inflight.ws !== ws) return true;

    clearTimeout(inflight.timer);
    inflight.cleanupSignal?.();
    this.pending.delete(msg.requestId);
    if (msg.ok) {
      inflight.resolve(msg.result);
    } else {
      inflight.reject(relayError(msg.error || "桌面浏览器执行失败", 502, "BROWSER_CLIENT_ERROR"));
    }
    return true;
  }

  /** Cleans up client registration and fails any pending requests bound to the closed socket. */
  handleDisconnect(ws: WebSocket): void {
    const client = this.clients.get(ws);
    this.clients.delete(ws);
    for (const [requestId, req] of this.pending) {
      if (req.ws !== ws) continue;
      clearTimeout(req.timer);
      req.cleanupSignal?.();
      this.pending.delete(requestId);
      req.reject(
        relayError(
          `桌面浏览器连接已断开 (${client?.clientId ?? req.clientId})`,
          503,
          "BROWSER_CLIENT_DISCONNECTED",
        ),
      );
    }
  }

  /** Resolves the target online client while enforcing ambiguity & capability version guards. */
  resolveClient(opts: {
    targetClientId?: string;
    requireUnambiguous?: boolean;
    minCapabilitiesVersion?: number;
  } = {}): BrowserRelayClientInfo {
    const client = this.selectClient(opts);
    const { ws: _ws, send: _send, lastSeenMs: _ms, ...info } = client;
    return { ...info };
  }

  /** Dispatches a `browser:request` frame to an online desktop browser client and awaits `browser:response`. */
  async invoke<T = unknown>(
    action: BrowserRelayAction,
    payload?: unknown,
    opts?: {
      targetClientId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      requireUnambiguous?: boolean;
      minCapabilitiesVersion?: number;
    },
  ): Promise<T> {
    const { result } = await this.invokeWithMeta<T>(action, payload, opts);
    return result;
  }

  /** Same as `invoke`, additionally returning the resolved `clientId` that executed the request. */
  async invokeWithMeta<T = unknown>(
    action: BrowserRelayAction,
    payload?: unknown,
    opts?: {
      targetClientId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      requireUnambiguous?: boolean;
      minCapabilitiesVersion?: number;
    },
  ): Promise<{ clientId: string; result: T }> {
    const client = this.selectClient({
      targetClientId: opts?.targetClientId,
      requireUnambiguous: opts?.requireUnambiguous,
      minCapabilitiesVersion: opts?.minCapabilitiesVersion,
    });
    const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
    const requestId = randomUUID();

    if (opts?.signal?.aborted) {
      throw relayError("调用方已取消浏览器请求", 499, "BROWSER_RELAY_ABORTED");
    }

    const result = await new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (opts?.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
      };

      const onAbort = opts?.signal
        ? () => {
            if (!this.pending.delete(requestId)) return;
            cleanup();
            this.sendCancelFrame(client, requestId);
            reject(
              relayError(
                `浏览器请求已被调用方取消 (action=${action}, clientId=${client.clientId})`,
                499,
                "BROWSER_RELAY_ABORTED",
              ),
            );
          }
        : undefined;

      const timer = setTimeout(() => {
        if (!this.pending.delete(requestId)) return;
        cleanup();
        this.sendCancelFrame(client, requestId);
        reject(
          relayError(
            `桌面浏览器响应超时 (${timeoutMs}ms, action=${action}, clientId=${client.clientId})`,
            504,
            "BROWSER_RELAY_TIMEOUT",
          ),
        );
      }, timeoutMs);

      if (opts?.signal && onAbort) opts.signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, {
        requestId,
        clientId: client.clientId,
        ws: client.ws,
        timer,
        cleanupSignal: onAbort && opts?.signal ? () => opts.signal!.removeEventListener("abort", onAbort) : undefined,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      const frame: BrowserWsServerMessage = {
        type: "browser:request",
        requestId,
        action,
        ...(payload !== undefined ? { payload } : {}),
      };
      try {
        client.send(client.ws, frame);
      } catch (err) {
        this.pending.delete(requestId);
        cleanup();
        reject(
          relayError(
            `发送桌面浏览器指令失败: ${err instanceof Error ? err.message : String(err)}`,
            502,
            "BROWSER_RELAY_SEND_FAILED",
          ),
        );
      }
    });

    return { clientId: client.clientId, result };
  }

  /** Releases all pending timers and client references during kernel shutdown. */
  dispose(): void {
    for (const [requestId, req] of this.pending) {
      clearTimeout(req.timer);
      req.cleanupSignal?.();
      this.pending.delete(requestId);
      req.reject(relayError("内核正在关闭，浏览器中继已取消", 503, "BROWSER_RELAY_DISPOSED"));
    }
    this.clients.clear();
  }

  private sendCancelFrame(client: ConnectedClient, targetRequestId: string): void {
    if (!this.isSocketOpen(client.ws)) return;
    try {
      client.send(client.ws, {
        type: "browser:request",
        requestId: randomUUID(),
        action: "cancel",
        payload: { targetRequestId },
      });
    } catch (err) {
      console.warn("[browser-relay] failed to dispatch cancel frame:", err);
    }
  }

  private isSocketOpen(ws: WebSocket): boolean {
    return ws.readyState === WebSocket.OPEN;
  }

  private selectClient(opts: {
    targetClientId?: string;
    requireUnambiguous?: boolean;
    minCapabilitiesVersion?: number;
  }): ConnectedClient {
    const openClients = [...this.clients.values()].filter((c) => this.isSocketOpen(c.ws));
    let selected: ConnectedClient;

    if (opts.targetClientId) {
      const matched = openClients.find((c) => c.clientId === opts.targetClientId);
      if (!matched) {
        throw relayError(
          `TARGET_CLIENT_OFFLINE: 未找到在线的桌面浏览器节点 (${opts.targetClientId})，请确认该桌面端已连接`,
          503,
          "TARGET_CLIENT_OFFLINE",
        );
      }
      selected = matched;
    } else {
      if (!openClients.length) {
        throw relayError(
          "当前没有在线的桌面浏览器客户端，请先启动 Syn 桌面端并保持连接",
          503,
          "BROWSER_CLIENT_OFFLINE",
        );
      }
      if (opts.requireUnambiguous && openClients.length >= 2) {
        const ids = openClients.map((c) => c.clientId).join(", ");
        throw relayError(
          `AMBIGUOUS_BROWSER_CLIENT: 当前有 ${openClients.length} 台桌面浏览器同时在线 (${ids})，写操作必须显式指定 targetClientId 以防操作错机器`,
          409,
          "AMBIGUOUS_BROWSER_CLIENT",
        );
      }
      openClients.sort((a, b) => b.lastSeenMs - a.lastSeenMs);
      selected = openClients[0]!;
    }

    const minVer = opts.minCapabilitiesVersion;
    if (minVer !== undefined && (selected.capabilitiesVersion ?? 1) < minVer) {
      throw relayError(
        `BROWSER_CLIENT_UPGRADE_REQUIRED: 桌面端 (${selected.clientId}) 浏览器协议版本为 v${selected.capabilitiesVersion ?? 1}，需要 v${minVer} 以上，请升级桌面端后再执行写操作`,
        409,
        "BROWSER_CLIENT_UPGRADE_REQUIRED",
      );
    }

    return selected;
  }
}

export interface RegisterBrowserCapabilitiesDeps {
  relay: BrowserControlRelay;
  definitions: CapabilityDefinition[];
}

function pushCapability<S extends import("zod").ZodType, R>(
  definitions: CapabilityDefinition[],
  def: CapabilityDefinition<S, R>,
): void {
  if (definitions.some((existing) => existing.id === def.id)) return;
  definitions.push(def as unknown as CapabilityDefinition);
}

function pruneBoundedMap(map: Map<string, IdempotencyTargetEntry>, now: number, maxEntries: number): void {
  for (const [k, v] of map) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

/**
 * Registers the minimal 2 browser tools (`browser_inspect`, `browser_act`) onto kernel
 * capability definitions so they are automatically exposed via HTTP API and MCP catalog.
 */
export function registerBrowserCapabilities({ relay, definitions }: RegisterBrowserCapabilitiesDeps): void {
  // Separate normal target bindings from uncertain-transport tombstones so normal writes never evict uncertain keys (B09).
  const idempotencyTargetMap = new Map<string, IdempotencyTargetEntry>();
  const uncertainTransportMap = new Map<string, IdempotencyTargetEntry>();

  pushCapability(definitions, {
    id: "browser_inspect",
    moduleId: "governance",
    title: "检查浏览器页面快照",
    description: "获取指定隔离 Space 的交互元素快照（支持 full/diff/spaces 模式、截图与人工接管状态）",
    inputSchema: BrowserInspectRequestSchema,
    permission: "normal",
    mutating: false,
    ephemeral: true,
    handler: async (input, ctx): Promise<BrowserInspectResult> => {
      const { clientId, result } = await relay.invokeWithMeta<BrowserInspectResult>("inspect", input, {
        targetClientId: input.targetClientId,
        signal: ctx.signal,
        minCapabilitiesVersion: input.mode === "spaces" ? BROWSER_CAPABILITIES_VERSION : undefined,
      });
      return result && typeof result === "object" ? { ...result, clientId } : result;
    },
  });

  pushCapability(definitions, {
    id: "browser_act",
    moduleId: "governance",
    title: "执行浏览器多步操作",
    description:
      "在指定隔离 Space 中执行单路或多路并发浏览器操作（支持 idempotencyKey 单源防重与人工接管/黑名单/验证码结构化回执）",
    inputSchema: BrowserActRequestSchema,
    permission: "normal",
    mutating: true,
    ephemeral: true,
    handler: async (input: BrowserActRequest, ctx): Promise<BrowserActResult> => {
      const inputKey = input.idempotencyKey?.trim() || undefined;
      const ctxKey = ctx.idempotencyKey?.trim() || undefined;
      if (inputKey && ctxKey && inputKey !== ctxKey) {
        throw relayError(
          "IDEMPOTENCY_CONFLICT: 请求头与参数中的 idempotencyKey 不一致",
          400,
          "IDEMPOTENCY_CONFLICT",
        );
      }
      const effectiveTopKey = inputKey ?? ctxKey;
      const normalizedInput: BrowserActRequest =
        effectiveTopKey && !input.idempotencyKey ? { ...input, idempotencyKey: effectiveTopKey } : input;

      const validation = validateBrowserActRequest(normalizedInput);
      if (!validation.ok) {
        throw relayError(validation.error, 400, "INVALID_ACT_REQUEST");
      }

      // All browser_act writes require desktop capabilitiesVersion >= 2 (B11).
      const targetClient = relay.resolveClient({
        targetClientId: normalizedInput.targetClientId,
        requireUnambiguous: true,
        minCapabilitiesVersion: BROWSER_CAPABILITIES_VERSION,
      });

      const boundKeys: Array<{ key: string; digest: string }> = [];
      if (validation.mode === "single") {
        const key = resolveSingleTaskIdempotencyKey(effectiveTopKey);
        if (key) {
          boundKeys.push({
            key,
            digest: computeBrowserActTaskDigest({
              clientId: targetClient.clientId,
              spaceId: normalizedInput.spaceId ?? "__active__",
              steps: normalizedInput.steps!,
              returnDiff: normalizedInput.returnDiff,
            }),
          });
        }
      } else {
        for (const task of normalizedInput.tasks!) {
          const key = resolveBatchTaskIdempotencyKey(task, effectiveTopKey);
          if (key) {
            boundKeys.push({
              key,
              digest: computeBrowserActTaskDigest({
                clientId: targetClient.clientId,
                spaceId: task.spaceId,
                steps: task.steps,
                returnDiff: task.returnDiff ?? normalizedInput.returnDiff,
              }),
            });
          }
        }
      }

      const now = Date.now();
      if (boundKeys.length > 0) {
        // Lookup first without evicting existing keys (B09).
        for (const { key, digest } of boundKeys) {
          const uncertain = uncertainTransportMap.get(key);
          if (uncertain && uncertain.expiresAt > now) {
            if (uncertain.clientId !== targetClient.clientId || uncertain.digest !== digest) {
              throw relayError(
                "IDEMPOTENCY_CONFLICT: 幂等键已绑定其他桌面节点或浏览器操作参数",
                409,
                "IDEMPOTENCY_CONFLICT",
              );
            }
            throw relayError(
              "UNCERTAIN_TRANSPORT_OUTCOME: 上次执行中途与桌面端断连或超时，结果未知，禁止自动重试以防重复提交，请先 browser_inspect 核实",
              409,
              "UNCERTAIN_TRANSPORT_OUTCOME",
            );
          }
          const existing = idempotencyTargetMap.get(key);
          if (existing && existing.expiresAt > now) {
            if (existing.clientId !== targetClient.clientId || existing.digest !== digest) {
              throw relayError(
                "IDEMPOTENCY_CONFLICT: 幂等键已绑定其他桌面节点或浏览器操作参数",
                409,
                "IDEMPOTENCY_CONFLICT",
              );
            }
          }
        }
        // Prune ONLY on write.
        for (const { key, digest } of boundKeys) {
          if (!idempotencyTargetMap.has(key)) {
            pruneBoundedMap(idempotencyTargetMap, now, MAX_IDEMPOTENCY_TARGET_ENTRIES);
          }
          idempotencyTargetMap.set(key, {
            clientId: targetClient.clientId,
            digest,
            expiresAt: now + IDEMPOTENCY_TARGET_TTL_MS,
          });
        }
      }

      try {
        const { clientId, result } = await relay.invokeWithMeta<BrowserActResult>("act", normalizedInput, {
          targetClientId: targetClient.clientId,
          timeoutMs: BROWSER_ACT_RELAY_TIMEOUT_MS,
          signal: ctx.signal,
          minCapabilitiesVersion: BROWSER_CAPABILITIES_VERSION,
        });
        return result && typeof result === "object" ? { ...result, clientId } : result;
      } catch (err) {
        const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
        if (typeof code === "string" && UNCERTAIN_TRANSPORT_CODES.has(code)) {
          const ts = Date.now();
          for (const { key, digest } of boundKeys) {
            if (!uncertainTransportMap.has(key)) {
              pruneBoundedMap(uncertainTransportMap, ts, MAX_UNCERTAIN_TRANSPORT_ENTRIES);
            }
            uncertainTransportMap.set(key, {
              clientId: targetClient.clientId,
              digest,
              expiresAt: ts + IDEMPOTENCY_TARGET_TTL_MS,
            });
          }
        }
        throw err;
      }
    },
  });
}
