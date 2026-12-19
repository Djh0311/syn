import { randomUUID } from "node:crypto";
import os from "node:os";
import {
  DEFAULT_KB_PRIMARY_HELPER_COMMAND,
  resolveKbPrimaryConfig,
  type KbPrimaryConfig,
} from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import {
  assertIsolatedSshAllowed,
  isSshTransportFailure,
  runRemoteOpsCommandWithInput,
  type InputCommandRunner,
} from "../ops/io";

export const KB_TAILSCALE_STICKY_TTL_MS = 15 * 60 * 1000;
const KB_WRITE_SERVER_ALIVE = { intervalSec: 5, countMax: 3 } as const;
const KB_READ_SERVER_ALIVE = { intervalSec: 3, countMax: 2 } as const;
const KB_WRITE_TIMEOUT_MS = 30_000;
const KB_READ_TIMEOUT_MS = 10_000;

export type KbRoute = "direct" | "tailscale";

export interface KbPrimaryFileMutation {
  relPath: string;
  content: string | null;
  expectSha256: string | null;
}

export interface KbPrimaryApplyRequest {
  writeId?: string;
  changeId?: string;
  node?: string;
  actor?: string;
  message: string;
  deadlineSec?: number;
  files: KbPrimaryFileMutation[];
}

export interface KbPrimaryApplyResult {
  ok: true;
  writeId: string;
  commitSha: string | null;
  head: string | null;
  noop?: boolean;
  idempotent?: boolean;
  route: KbRoute;
  usedTailscale: boolean;
}

export interface KbPrimaryStatusResult {
  ok: true;
  found: boolean;
  commitSha?: string;
  head?: string | null;
  route: KbRoute;
}

export interface KbPrimaryHelloResult {
  ok: true;
  v: number;
  helperSha256: string;
  lockPath: string;
  prefix: string;
  route: KbRoute;
}

export interface KbPrimaryTransportResponse {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type KbPrimaryTransport = (
  payload: Record<string, unknown>,
  ctx: {
    host: string;
    route: KbRoute;
    timeoutMs: number;
    serverAlive: { intervalSec: number; countMax: number };
    connectTimeoutSec?: number;
  },
) => Promise<KbPrimaryTransportResponse>;

export class KbPrimaryError extends Error {
  readonly status: number;
  readonly statusCode: number;
  readonly code: string;
  readonly writeId?: string;
  readonly retryAfterMs?: number;
  readonly conflicts?: Array<{ relPath: string; expected: string | null; actual: string | null }>;

  constructor(
    status: number,
    code: string,
    message: string,
    opts?: {
      writeId?: string;
      retryAfterMs?: number;
      conflicts?: Array<{ relPath: string; expected: string | null; actual: string | null }>;
    },
  ) {
    super(message);
    this.name = "KbPrimaryError";
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.writeId = opts?.writeId;
    this.retryAfterMs = opts?.retryAfterMs;
    this.conflicts = opts?.conflicts;
  }
}

// Shared 15-minute Tailscale sticky routing table (in-memory only, 0 disk state files).
const stickyTailscaleUntil = new Map<string, number>();

export function stickyRouteKey(host: string, fallbackHost?: string): string {
  return `${host}::${fallbackHost ?? ""}`;
}

export function getPreferredKbRoute(
  host: string,
  fallbackHost?: string,
  nowMs: number = Date.now(),
): KbRoute {
  if (!fallbackHost || fallbackHost === host) return "direct";
  const key = stickyRouteKey(host, fallbackHost);
  const until = stickyTailscaleUntil.get(key);
  if (until !== undefined && nowMs < until) {
    return "tailscale";
  }
  if (until !== undefined) stickyTailscaleUntil.delete(key);
  return "direct";
}

export function recordTailscaleSticky(
  host: string,
  fallbackHost?: string,
  nowMs: number = Date.now(),
  ttlMs: number = KB_TAILSCALE_STICKY_TTL_MS,
): number {
  const key = stickyRouteKey(host, fallbackHost);
  const until = nowMs + ttlMs;
  stickyTailscaleUntil.set(key, until);
  return until;
}

export function clearTailscaleSticky(host: string, fallbackHost?: string): void {
  stickyTailscaleUntil.delete(stickyRouteKey(host, fallbackHost));
}

export function resetKbStickyRoutes(): void {
  stickyTailscaleUntil.clear();
}

function splitHelperCommand(cmd: string): string[] {
  const tokens = cmd.trim().split(/\s+/).filter(Boolean);
  return tokens.length ? tokens : DEFAULT_KB_PRIMARY_HELPER_COMMAND.split(/\s+/);
}

function parseHelperJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* continue */
    }
  }
  return null;
}

function isTransportFailureResult(res: KbPrimaryTransportResponse, json: Record<string, unknown> | null): boolean {
  if (res.timedOut) return true;
  if (res.code === 255) return true;
  if (res.code === 124 || json?.code === "timeout") return true;
  if (json !== null) return false;
  return isSshTransportFailure({ code: res.code, stderr: res.stderr, timedOut: res.timedOut });
}

function mapRemoteApplicationError(
  res: KbPrimaryTransportResponse,
  json: Record<string, unknown> | null,
  writeId?: string,
): KbPrimaryError {
  const remoteCode = typeof json?.code === "string" ? json.code : "";
  const rawMessage = typeof json?.message === "string" ? json.message : "";
  const stderr = res.stderr ?? "";

  if (res.code === 49 || remoteCode === "conflict") {
    const conflicts = Array.isArray(json?.conflicts)
      ? (json.conflicts as Array<{ relPath: string; expected: string | null; actual: string | null }>)
      : undefined;
    return new KbPrimaryError(
      409,
      "conflict",
      redactSecrets(rawMessage || "知识库文档在远端主本已被更新，请刷新后再试"),
      { writeId, conflicts },
    );
  }

  if (res.code === 75 || remoteCode === "busy" || remoteCode === "non_fast_forward") {
    return new KbPrimaryError(
      503,
      remoteCode === "non_fast_forward" ? "non_fast_forward" : "busy",
      redactSecrets(rawMessage || "远端知识主本写入锁正忙，请稍后重试"),
      { writeId, retryAfterMs: 3000 },
    );
  }

  if (res.code === 42 || remoteCode === "rejected_by_policy") {
    // Preserve policy gate rejection stderr/message verbatim without dropping details.
    const verbatim = rawMessage || stderr.trim() || "中心仓门禁拒绝本次写入";
    return new KbPrimaryError(422, "rejected_by_policy", redactSecrets(verbatim), { writeId });
  }

  if (res.code === 40 || remoteCode === "invalid_path") {
    return new KbPrimaryError(
      400,
      "invalid_path",
      redactSecrets(rawMessage || "知识库路径非法或受保护"),
      { writeId },
    );
  }

  if (res.code === 2 || remoteCode === "bad_request" || remoteCode === "payload_too_large") {
    return new KbPrimaryError(
      remoteCode === "payload_too_large" ? 413 : 400,
      remoteCode || "bad_request",
      redactSecrets(rawMessage || stderr || "知识库主本写入参数无效"),
      { writeId },
    );
  }

  return new KbPrimaryError(
    500,
    remoteCode || "remote_error",
    redactSecrets(rawMessage || stderr || `远端主本助手异常退出（code=${res.code}）`),
    { writeId },
  );
}

export interface KbPrimaryClientOptions {
  config: KbPrimaryConfig;
  transport?: KbPrimaryTransport;
  inputRunner?: InputCommandRunner;
  now?: () => number;
  writeTimeoutMs?: number;
  readTimeoutMs?: number;
  allowCustomHost?: boolean;
  isCircuitOpen?: () => { open: boolean; retryAfterMs?: number };
  onOutcome?: (outcome: {
    reachable: boolean;
    route: KbRoute;
    writeId?: string;
    writeStatus?: "ok" | "failed" | "unknown";
    commitSha?: string | null;
  }) => void;
}

export class KbPrimaryClient {
  readonly config: ReturnType<typeof resolveKbPrimaryConfig>;
  private readonly customTransport?: KbPrimaryTransport;
  private readonly inputRunner?: InputCommandRunner;
  private readonly now: () => number;
  private readonly writeTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly allowCustomHost: boolean;
  private readonly isCircuitOpen?: () => { open: boolean; retryAfterMs?: number };
  private readonly onOutcome?: KbPrimaryClientOptions["onOutcome"];

  constructor(options: KbPrimaryClientOptions) {
    this.config = resolveKbPrimaryConfig(options.config);
    this.customTransport = options.transport;
    this.inputRunner = options.inputRunner;
    this.now = options.now ?? Date.now;
    this.writeTimeoutMs = options.writeTimeoutMs ?? KB_WRITE_TIMEOUT_MS;
    this.readTimeoutMs = options.readTimeoutMs ?? KB_READ_TIMEOUT_MS;
    this.allowCustomHost = true;
    this.isCircuitOpen = options.isCircuitOpen;
    this.onOutcome = options.onOutcome;
  }

  private routeOrder(): Array<{ host: string; route: KbRoute }> {
    const directHost = this.config.host;
    const fallbackHost = this.config.fallbackHost;
    const hasFallback = Boolean(fallbackHost && fallbackHost !== directHost);
    const preferred = getPreferredKbRoute(directHost, fallbackHost, this.now());
    if (preferred === "tailscale" && hasFallback) {
      return [
        { host: fallbackHost, route: "tailscale" },
        { host: directHost, route: "direct" },
      ];
    }
    return hasFallback
      ? [
          { host: directHost, route: "direct" },
          { host: fallbackHost, route: "tailscale" },
        ]
      : [{ host: directHost, route: "direct" }];
  }

  private assertNotForceOffline(): void {
    if (process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE === "1") {
      throw new KbPrimaryError(
        503,
        "offline",
        "远端知识主本处于离线模拟状态（SYN_V2_KB_PRIMARY_FORCE_OFFLINE=1），本机镜像未改动",
        { retryAfterMs: 5000 },
      );
    }
  }

  private async sendPayload(
    payload: Record<string, unknown>,
    target: { host: string; route: KbRoute },
    kind: "read" | "write",
  ): Promise<KbPrimaryTransportResponse> {
    this.assertNotForceOffline();
    const serverAlive = kind === "write" ? KB_WRITE_SERVER_ALIVE : KB_READ_SERVER_ALIVE;
    const timeoutMs = kind === "write" ? this.writeTimeoutMs : this.readTimeoutMs;
    const connectTimeoutSec = kind === "read" ? 3 : 5;

    if (this.customTransport) {
      return this.customTransport(payload, {
        host: target.host,
        route: target.route,
        timeoutMs,
        serverAlive,
        connectTimeoutSec,
      });
    }

    if (this.config.transport === "mock") {
      throw new KbPrimaryError(503, "mock_transport_missing", "Mock kbPrimary transport 未注入");
    }

    assertIsolatedSshAllowed(target.host, { hasInjectedRunner: Boolean(this.inputRunner) });
    const argv = splitHelperCommand(this.config.helperCommand);
    const res = await runRemoteOpsCommandWithInput(target.host, argv, JSON.stringify(payload) + "\n", {
      timeoutMs,
      noFallback: true,
      mutating: kind === "write",
      serverAlive,
      connectTimeoutSec,
      allowCustomHost: this.allowCustomHost,
      inputRunner: this.inputRunner,
    });
    return {
      ok: res.ok,
      code: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    };
  }

  async hello(): Promise<KbPrimaryHelloResult> {
    const routes = this.routeOrder();
    let lastErr: unknown;
    for (const target of routes) {
      try {
        const res = await this.sendPayload({ v: 1, op: "hello" }, target, "read");
        const json = parseHelperJson(res.stdout);
        if (res.ok && json?.ok === true) {
          if (target.route === "tailscale" && routes[0]?.route === "direct") {
            recordTailscaleSticky(this.config.host, this.config.fallbackHost, this.now());
          } else if (target.route === "direct" && routes[0]?.route === "tailscale") {
            clearTailscaleSticky(this.config.host, this.config.fallbackHost);
          }
          this.onOutcome?.({ reachable: true, route: target.route });
          return {
            ok: true,
            v: Number(json.v ?? 1),
            helperSha256: String(json.helperSha256 ?? ""),
            lockPath: String(json.lockPath ?? ""),
            prefix: String(json.prefix ?? "01-精华层"),
            route: target.route,
          };
        }
        if (!isTransportFailureResult(res, json)) {
          throw mapRemoteApplicationError(res, json);
        }
        lastErr = new KbPrimaryError(503, "unreachable", res.stderr || "SSH 握手不可达");
      } catch (err) {
        if (err instanceof KbPrimaryError && err.status !== 503) throw err;
        lastErr = err;
      }
    }
    this.onOutcome?.({ reachable: false, route: "direct" });
    throw lastErr instanceof Error
      ? lastErr
      : new KbPrimaryError(503, "unreachable", "远端知识主本不可达");
  }

  async status(writeId: string): Promise<KbPrimaryStatusResult> {
    const routes = this.routeOrder();
    let lastErr: unknown;
    for (const target of routes) {
      try {
        const res = await this.sendPayload({ v: 1, op: "status", writeId }, target, "read");
        const json = parseHelperJson(res.stdout);
        if (res.ok && json?.ok === true) {
          this.onOutcome?.({ reachable: true, route: target.route });
          return {
            ok: true,
            found: Boolean(json.found),
            ...(typeof json.commitSha === "string" ? { commitSha: json.commitSha } : {}),
            ...(json.head !== undefined ? { head: json.head as string | null } : {}),
            route: target.route,
          };
        }
        if (!isTransportFailureResult(res, json)) {
          throw mapRemoteApplicationError(res, json, writeId);
        }
        lastErr = new KbPrimaryError(503, "unreachable", res.stderr || "状态核对通道不可达", { writeId });
      } catch (err) {
        if (err instanceof KbPrimaryError && err.status !== 503) throw err;
        lastErr = err;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new KbPrimaryError(503, "unreachable", "状态核对通道不可达", { writeId });
  }

  async apply(request: KbPrimaryApplyRequest): Promise<KbPrimaryApplyResult> {
    const writeId = request.writeId?.trim() || randomUUID();
    this.assertNotForceOffline();

    const circuit = this.isCircuitOpen?.();
    if (circuit?.open) {
      this.onOutcome?.({ reachable: false, route: "direct", writeId, writeStatus: "failed" });
      throw new KbPrimaryError(
        503,
        "circuit_open",
        "远端知识主本处于离线熔断期，请稍后再试（本机镜像未改动）",
        { writeId, retryAfterMs: circuit.retryAfterMs ?? 30_000 },
      );
    }

    const payload: Record<string, unknown> = {
      v: 1,
      op: "apply",
      writeId,
      changeId: request.changeId ?? writeId,
      node: request.node ?? os.hostname(),
      actor: request.actor ?? "syn",
      message: request.message,
      deadlineSec: request.deadlineSec ?? 25,
      files: request.files.map((f) => ({
        relPath: f.relPath,
        content: f.content,
        expectSha256: f.expectSha256 ?? null,
      })),
    };

    const routes = this.routeOrder();
    let hadTimeout = false;

    for (let i = 0; i < routes.length; i++) {
      const target = routes[i]!;
      const res = await this.sendPayload(payload, target, "write");
      const json = parseHelperJson(res.stdout);

      if (res.ok && json?.ok === true) {
        if (target.route === "tailscale" && routes[0]?.route === "direct") {
          recordTailscaleSticky(this.config.host, this.config.fallbackHost, this.now());
        } else if (target.route === "direct" && routes[0]?.route === "tailscale") {
          clearTailscaleSticky(this.config.host, this.config.fallbackHost);
        }
        const commitSha = typeof json.commitSha === "string" ? json.commitSha : null;
        this.onOutcome?.({
          reachable: true,
          route: target.route,
          writeId,
          writeStatus: "ok",
          commitSha,
        });
        return {
          ok: true,
          writeId,
          commitSha,
          head: typeof json.head === "string" ? json.head : commitSha,
          ...(json.noop ? { noop: true } : {}),
          ...(json.idempotent ? { idempotent: true } : {}),
          route: target.route,
          usedTailscale: target.route === "tailscale",
        };
      }

      if (!isTransportFailureResult(res, json)) {
        if (target.route === "tailscale" && routes[0]?.route === "direct") {
          recordTailscaleSticky(this.config.host, this.config.fallbackHost, this.now());
        }
        const mapped = mapRemoteApplicationError(res, json, writeId);
        // 409 conflict & 400 validation errors mean remote is reachable; 422/5xx/75 are write failures.
        const isHardFailure = mapped.status !== 409 && mapped.status !== 400 && mapped.status !== 413;
        this.onOutcome?.({
          reachable: true,
          route: target.route,
          writeId,
          ...(isHardFailure ? { writeStatus: "failed" as const } : {}),
        });
        throw mapped;
      }

      if (
        res.timedOut ||
        res.code === 124 ||
        json?.code === "timeout" ||
        (res.code === 255 && /\b(?:timeout|timed out)\b|broken pipe|connection reset/i.test(res.stderr ?? ""))
      ) {
        hadTimeout = true;
      }
      // On transport failure (exit 255 or timedOut), retry ONCE on the alternate route with the exact same writeId & expectSha256.
    }

    if (hadTimeout) {
      try {
        const checked = await this.status(writeId);
        if (checked.found) {
          const commitSha = checked.commitSha ?? null;
          this.onOutcome?.({
            reachable: true,
            route: checked.route,
            writeId,
            writeStatus: "ok",
            commitSha,
          });
          return {
            ok: true,
            writeId,
            commitSha,
            head: checked.head ?? commitSha,
            idempotent: true,
            route: checked.route,
            usedTailscale: checked.route === "tailscale",
          };
        }
        this.onOutcome?.({
          reachable: true,
          route: checked.route,
          writeId,
          writeStatus: "failed",
        });
        throw new KbPrimaryError(
          503,
          "write_not_committed",
          "写入超时后核对远端知识主本确认未提交，本机镜像未改动，请稍后重试",
          { writeId, retryAfterMs: 3000 },
        );
      } catch (err) {
        if (err instanceof KbPrimaryError && err.code === "write_not_committed") throw err;
        this.onOutcome?.({
          reachable: false,
          route: "direct",
          writeId,
          writeStatus: "unknown",
        });
        throw new KbPrimaryError(
          504,
          "unknown_outcome",
          `结果核对中（writeId=${writeId}），两条线路均超时，等待重连后自动核对`,
          { writeId },
        );
      }
    }

    this.onOutcome?.({
      reachable: false,
      route: "direct",
      writeId,
      writeStatus: "failed",
    });
    throw new KbPrimaryError(
      503,
      "unreachable",
      "远端知识主本双线路（直连与 Tailscale）均不可达，本机镜像保持只读未改动",
      { writeId, retryAfterMs: 5000 },
    );
  }
}
