import { z } from "zod";
import { isOfficialCursorEntry, isOfficialDevinEntry, type Entry } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { httpError } from "../db";
import type { SessionRpc } from "./types";

const CURSOR_HANDSHAKE_TIMEOUT_MS = 20_000;

const preparedFactoryHomeSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("factory"),
  accountId: z.string().min(1),
  homeDir: z.string().min(1),
  authMode: z.enum(["oauth", "api-key"]),
});

const preparedCursorHomeSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("cursor"),
  accountId: z.string().min(1),
  homeDir: z.string().min(1),
  xdgConfigHome: z.string().min(1),
  xdgDataHome: z.string().min(1),
});

const leaseIssueSchema = z.object({
  access: z.string().min(1),
  expiresAt: z.number().optional(),
});

function gatewayBaseUrl(ownGatewayUrl?: string): string {
  return (ownGatewayUrl || process.env.SYN_GATEWAY_URL || "http://127.0.0.1:3460").replace(/\/+$/, "");
}

async function postGatewayJson(url: string, body: Record<string, unknown>, label: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw httpError(503, `无法连接本机账号网关（${label}）：${err instanceof Error ? err.message : String(err)}`);
  }
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const errField = payload && typeof payload === "object" && "error" in payload ? (payload as { error?: unknown }).error : undefined;
    const msg =
      typeof errField === "string" && errField.trim()
        ? errField.trim()
        : errField && typeof errField === "object" && "message" in errField && typeof (errField as { message?: unknown }).message === "string"
          ? (errField as { message: string }).message.trim()
          : `${label}失败（HTTP ${res.status}）`;
    const err = httpError(res.status >= 400 && res.status < 600 ? res.status : 500, msg);
    if (res.status === 409 && /No unexpired access grant|expired|invalid_grant/i.test(msg)) {
      Object.assign(err, { code: "login_expired" });
    }
    throw err;
  }
  return payload;
}

export function withFactorySafeArgs(args?: string[]): string[] {
  const base = args?.length ? [...args] : ["acp"];
  if (!base.includes("acp")) return base;
  if (!base.includes("--no-telemetry")) base.push("--no-telemetry");
  if (!base.includes("--no-cloud-sync")) base.push("--no-cloud-sync");
  return base;
}

/**
 * Devin CLI returns an empty `model` configOption (`options: []`, `currentValue: ""`)
 * instead of a JSON-RPC error when `XDG_DATA_HOME` has no valid credentials.
 * Fail fast with `login_expired` so callers prompt re-login instead of showing an empty catalog.
 */
export function assertDevinSessionAuthenticated(entry: Pick<Entry, "id" | "command">, rawConfigOptions: unknown): void {
  if (!isOfficialDevinEntry(entry) || !Array.isArray(rawConfigOptions)) return;
  const modelOpt = rawConfigOptions.find(
    (o): o is RpcData => Boolean(o && typeof o === "object" && ((o as RpcData).category === "model" || (o as RpcData).id === "model")),
  );
  if (!modelOpt) return;
  const opts = Array.isArray(modelOpt.options) ? modelOpt.options : [];
  if (opts.length === 0) {
    throw Object.assign(
      Error("Devin 未登录或凭据已失效（ACP 模型列表为空），请前往用量页一键重新登录或执行 devin auth login"),
      { code: "login_expired", source: "local", stage: "handshake" },
    );
  }
}

/**
 * Devin emits a second `usage_update` frame at turn end carrying
 * `_meta["cognition.ai/subagent_context"]`. Ignore that duplicate subagent-scoped
 * frame so context usage and turn usage are not overwritten or double-counted.
 */
export function isDuplicateDevinSubagentUsageUpdate(update: RpcData, entry?: Pick<Entry, "id" | "command">): boolean {
  if (entry && !isOfficialDevinEntry(entry)) return false;
  const meta = update?._meta && typeof update._meta === "object" ? (update._meta as Record<string, unknown>) : undefined;
  return Boolean(meta && meta["cognition.ai/subagent_context"]);
}

export function withCursorAntiHangEnv(entry: Pick<Entry, "id" | "command">, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isOfficialCursorEntry(entry)) return env ?? {};
  return { ...(env ?? {}), NO_OPEN_BROWSER: "1" };
}

export class FactoryAccountRpc implements SessionRpc {
  private inner?: Rpc;
  private closed = false;

  constructor(
    private entry: Entry,
    private cwd: string,
    private dir: string,
    private receive: (m: RpcData) => void,
    private exit: () => void,
    private env: NodeJS.ProcessEnv,
    private ownGatewayUrl: string | undefined,
    private accountId: string,
  ) {}

  get child() {
    return this.inner?.child;
  }

  async init() {
    if (this.closed) throw Error("RPC closed");
    if (!this.inner) {
      const base = gatewayBaseUrl(this.ownGatewayUrl);
      const prepared = preparedFactoryHomeSchema.parse(
        await postGatewayJson(
          `${base}/api/native/factory/prepare-home`,
          { provider: "factory", accountId: this.accountId },
          "准备 Factory 账号环境",
        ),
      );
      let factoryApiKey: string | undefined;
      if (prepared.authMode === "api-key") {
        const lease = leaseIssueSchema.parse(
          await postGatewayJson(
            `${base}/api/leases`,
            { provider: "factory", accountId: prepared.accountId, requester: "syn-factory-acp", ttlSec: 900 },
            "获取 Factory API Key",
          ),
        );
        factoryApiKey = lease.access;
      }
      if (this.closed) throw Error("RPC closed");
      const isolatedEntry: Entry = {
        ...this.entry,
        args: withFactorySafeArgs(this.entry.args),
      };
      this.inner = new Rpc(isolatedEntry, this.cwd, this.dir, this.receive, this.exit, {
        ...this.env,
        HOME: prepared.homeDir,
        USERPROFILE: prepared.homeDir,
        ...(factoryApiKey ? { FACTORY_API_KEY: factoryApiKey } : {}),
      });
    }
    return this.inner.init();
  }

  send(m: RpcData) {
    this.inner?.send(m);
  }

  call(method: string, params: RpcData, timeoutMs?: number) {
    if (!this.inner) return Promise.reject(Error("Factory RPC not initialized"));
    return this.inner.call(method, params, timeoutMs);
  }

  async close() {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    if (inner) await inner.close();
  }
}

export class CursorAccountRpc implements SessionRpc {
  private inner?: Rpc;
  private closed = false;

  constructor(
    private entry: Entry,
    private cwd: string,
    private dir: string,
    private receive: (m: RpcData) => void,
    private exit: () => void,
    private env: NodeJS.ProcessEnv,
    private ownGatewayUrl: string | undefined,
    private accountId: string,
  ) {}

  get child() {
    return this.inner?.child;
  }

  async init() {
    if (this.closed) throw Error("RPC closed");
    if (!this.inner) {
      const base = gatewayBaseUrl(this.ownGatewayUrl);
      const prepared = preparedCursorHomeSchema.parse(
        await postGatewayJson(
          `${base}/api/native/cursor/prepare-home`,
          { provider: "cursor", accountId: this.accountId },
          "准备 Cursor 账号环境",
        ),
      );
      let lease: z.infer<typeof leaseIssueSchema>;
      try {
        lease = leaseIssueSchema.parse(
          await postGatewayJson(
            `${base}/api/leases`,
            { provider: "cursor", accountId: prepared.accountId, requester: "syn-cursor-acp", ttlSec: 900 },
            "获取 Cursor 访问令牌",
          ),
        );
      } catch (err) {
        const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
        const code = (err as { code?: unknown })?.code;
        if (code === "login_expired" || status === 401 || status === 409) {
          const msg = err instanceof Error ? err.message : String(err);
          throw Object.assign(
            Error(`Cursor 账号 ${prepared.accountId} 缺少有效访问令牌（${msg}），请前往用量页点击一键重新登录`),
            { code: "login_expired", source: "local", stage: "handshake" },
          );
        }
        throw err;
      }
      if (this.closed) throw Error("RPC closed");
      this.inner = new Rpc(this.entry, this.cwd, this.dir, this.receive, this.exit, {
        ...this.env,
        HOME: prepared.homeDir,
        USERPROFILE: prepared.homeDir,
        XDG_CONFIG_HOME: prepared.xdgConfigHome,
        XDG_DATA_HOME: prepared.xdgDataHome,
        CURSOR_AUTH_TOKEN: lease.access,
        NO_OPEN_BROWSER: "1",
      });
    }
    return this.inner.init();
  }

  send(m: RpcData) {
    this.inner?.send(m);
  }

  call(method: string, params: RpcData, timeoutMs?: number) {
    if (!this.inner) return Promise.reject(Error("Cursor RPC not initialized"));
    const effectiveTimeout =
      timeoutMs ??
      (method === "session/new" || method === "authenticate" ? CURSOR_HANDSHAKE_TIMEOUT_MS : undefined);
    return this.inner.call(method, params, effectiveTimeout);
  }

  async close() {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    if (inner) await inner.close();
  }
}
