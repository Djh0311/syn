/**
 * Full-jitter exponential reconnect backoff: `min(maxMs, baseMs * 2**attempt)`
 * capped, then jittered into `[ceiling/2, ceiling)`. Full jitter keeps a fleet
 * of clients from retrying in lockstep.
 */
export function reconnectBackoffDelay(
  attempt: number,
  options: { readonly baseMs: number; readonly maxMs: number },
): number {
  const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** attempt);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

export const REMOTE_SOCKET_POLICY = {
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 20_000,
  healthPingIntervalMs: 25_000,
  healthPingTimeoutMs: 15_000,
  // Fetch a snapshot once, then give the ticket and socket their own budget.
  snapshotTimeoutMs: 30_000,
  connectTimeoutMs: 15_000,
} as const;

export const REMOTE_ACCESS_SESSION_EXPIRED_REASON = "Remote access session expired";

export class RemoteSocketReconnectPolicy {
  private attempt = 0;

  constructor(
    private readonly bounds: { readonly baseMs: number; readonly maxMs: number } = {
      baseMs: REMOTE_SOCKET_POLICY.reconnectBaseMs,
      maxMs: REMOTE_SOCKET_POLICY.reconnectMaxMs,
    },
  ) {}

  nextDelay(): number {
    const delay = reconnectBackoffDelay(this.attempt, this.bounds);
    this.attempt += 1;
    return delay;
  }

  reset(): void {
    this.attempt = 0;
  }
}

interface RemoteSocketHealthMonitorOptions<Socket> {
  readonly isCurrent: (socket: Socket) => boolean;
  readonly isOpen: (socket: Socket) => boolean;
  readonly send: (socket: Socket, payload: string) => void;
  readonly onDead: (socket: Socket) => void;
  readonly onPong?: (sample: RemoteSocketRoundtripSample) => void;
}

export interface RemoteSocketRoundtripSample {
  readonly rttMs: number;
  readonly sampledAt: number;
}

/** Shared correlated ping/pong timeout policy for remote event sockets. */
export class RemoteSocketHealthMonitor<Socket> {
  private missed = 0;
  private pendingId: string | null = null;
  private pendingStartedAt: number | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RemoteSocketHealthMonitorOptions<Socket>) {}

  probe(socket: Socket): void {
    if (
      !this.options.isCurrent(socket) ||
      !this.options.isOpen(socket) ||
      this.pendingId !== null
    ) {
      return;
    }
    const id = crypto.randomUUID();
    this.pendingId = id;
    this.pendingStartedAt = performance.now();
    try {
      this.options.send(socket, JSON.stringify({ type: "ping", id, sentAt: Date.now() }));
    } catch {
      this.reset();
      this.options.onDead(socket);
      return;
    }
    this.timeout = setTimeout(() => {
      if (this.pendingId !== id) return;
      this.pendingId = null;
      this.pendingStartedAt = null;
      this.timeout = null;
      if (!this.options.isCurrent(socket)) return;
      if (++this.missed >= 2) this.options.onDead(socket);
    }, REMOTE_SOCKET_POLICY.healthPingTimeoutMs);
  }

  acceptPong(id: string | undefined): boolean {
    if (id !== this.pendingId) return false;
    const startedAt = this.pendingStartedAt;
    const sampledAt = Date.now();
    const rttMs = startedAt === null ? undefined : Math.max(0, performance.now() - startedAt);
    this.reset();
    if (rttMs !== undefined) this.options.onPong?.({ rttMs, sampledAt });
    return true;
  }

  noteActivity(): void {
    this.reset();
  }

  reset(): void {
    this.missed = 0;
    this.pendingId = null;
    this.pendingStartedAt = null;
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
  }
}

export function isUnauthorizedRemoteSocketClose(code: number, reason: string): boolean {
  return code === 1008 || code === 401 || code === 403 || reason.toLowerCase() === "unauthorized" || reason === REMOTE_ACCESS_SESSION_EXPIRED_REASON;
}
