import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  parseDevinAuthStatusOutput,
  type DevinAuthStatus,
} from "../../shared/devinAuthParser";
import type { Entry } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { httpError } from "../db";
import {
  checkDefaultNativeAccountChanged,
  CursorAccountRpc,
  FactoryAccountRpc,
  isDevinAuthError,
  readFileFingerprint,
  reclassifyDevinAuthError,
  resolveNativeVaultAccount,
  type NativeAccountRpcOptions,
  type NativeVaultProvider,
} from "./nativeAcpAuth";
import type { SessionRpc } from "./types";

export { parseDevinAuthStatusOutput, type DevinAuthStatus };

const execFileAsync = promisify(execFile);

const preparedDevinHomeSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("devin"),
  accountId: z.string().min(1),
  xdgDataHome: z.string().min(1),
  xdgConfigHome: z.string().min(1),
});

export type PreparedDevinHome = z.infer<typeof preparedDevinHomeSchema>;

export async function probeDevinAuth(
  command: string,
  timeoutMs = 6000,
  env?: NodeJS.ProcessEnv,
): Promise<DevinAuthStatus> {
  const observedAt = new Date().toISOString();
  if (!command?.trim()) return { loggedIn: false, observedAt };
  try {
    const { stdout } = await execFileAsync(command, ["auth", "status", "--process-model", "in-process"], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    return parseDevinAuthStatusOutput(String(stdout ?? ""), observedAt);
  } catch {
    return { loggedIn: false, observedAt };
  }
}

export function withDevinInProcessArgs(args?: string[]): string[] {
  const base = args?.length ? [...args] : ["acp"];
  if (!base.includes("acp")) return base;
  const cleaned: string[] = [];
  for (let i = 0; i < base.length; i += 1) {
    const arg = base[i]!;
    if (arg === "--process-model") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--process-model=")) continue;
    cleaned.push(arg);
  }
  return [...cleaned, "--process-model", "in-process"];
}

export async function prepareDevinHomeForAccount(
  ownGatewayUrl: string | undefined,
  accountId: string,
): Promise<PreparedDevinHome> {
  const baseUrl = (ownGatewayUrl || process.env.SYN_GATEWAY_URL || "http://127.0.0.1:3460").replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/native/devin/prepare-home`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "devin", accountId }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw httpError(503, `无法连接本机账号网关准备 Devin 账号环境：${error instanceof Error ? error.message : String(error)}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errField = payload && typeof payload === "object" && "error" in payload ? (payload as { error?: unknown }).error : undefined;
    const msg =
      typeof errField === "string" && errField.trim()
        ? errField.trim()
        : errField && typeof errField === "object" && "message" in errField && typeof (errField as { message?: unknown }).message === "string"
          ? (errField as { message: string }).message.trim()
          : `准备 Devin 账号环境失败（HTTP ${res.status}）`;
    throw httpError(res.status >= 400 && res.status < 600 ? res.status : 500, msg);
  }
  return preparedDevinHomeSchema.parse(payload);
}

export class DevinAccountRpc implements SessionRpc {
  private inner?: Rpc;
  private closed = false;
  private explicitAccountId?: string;
  resolvedAccountId?: string;
  private credentialFingerprint?: string;
  private spawnEnv?: NodeJS.ProcessEnv;

  constructor(
    private entry: Entry,
    private cwd: string,
    private dir: string,
    private receive: (m: RpcData) => void,
    private exit: () => void,
    private env: NodeJS.ProcessEnv,
    private ownGatewayUrl: string | undefined,
    accountId?: string,
    private opts?: NativeAccountRpcOptions,
  ) {
    this.explicitAccountId = accountId?.trim() || undefined;
  }

  get child() {
    return this.inner?.child;
  }

  getAccountEnv(): NodeJS.ProcessEnv | undefined {
    return this.spawnEnv ?? this.env;
  }

  async init() {
    if (this.closed) throw Error("RPC closed");
    if (!this.inner) {
      const isolatedEntry: Entry = {
        ...this.entry,
        args: withDevinInProcessArgs(this.entry.args),
      };
      let targetAccountId = this.explicitAccountId;
      if (!targetAccountId) {
        const resolved = await resolveNativeVaultAccount({
          provider: "devin",
          ownGatewayUrl: this.ownGatewayUrl,
          dir: this.dir,
        });
        targetAccountId = resolved?.accountId;
      }
      if (this.closed) throw Error("RPC closed");
      if (!targetAccountId) {
        this.spawnEnv = this.env;
        this.inner = new Rpc(isolatedEntry, this.cwd, this.dir, this.receive, this.exit, this.env);
      } else {
        const prepared = await prepareDevinHomeForAccount(this.ownGatewayUrl, targetAccountId);
        if (this.closed) throw Error("RPC closed");
        this.resolvedAccountId = prepared.accountId;
        this.credentialFingerprint = readFileFingerprint(path.join(prepared.xdgDataHome, "devin", "credentials.toml"));
        this.opts?.onResolvedAccount?.(prepared.accountId);
        this.spawnEnv = {
          ...this.env,
          XDG_DATA_HOME: prepared.xdgDataHome,
          XDG_CONFIG_HOME: prepared.xdgConfigHome,
        };
        this.inner = new Rpc(isolatedEntry, this.cwd, this.dir, this.receive, this.exit, this.spawnEnv);
      }
    }
    return this.inner.init();
  }

  async hasRotatedCredentials(): Promise<boolean> {
    if (this.closed) return false;
    const acctCheck = await checkDefaultNativeAccountChanged({
      provider: "devin",
      currentAccountId: this.resolvedAccountId,
      explicitAccountId: this.explicitAccountId,
      ownGatewayUrl: this.ownGatewayUrl,
      dir: this.dir,
    });
    if (acctCheck.changed) return true;
    const targetAccountId = this.explicitAccountId ?? this.resolvedAccountId;
    if (!targetAccountId) return false;
    try {
      const prepared = await prepareDevinHomeForAccount(this.ownGatewayUrl, targetAccountId);
      const fp = readFileFingerprint(path.join(prepared.xdgDataHome, "devin", "credentials.toml"));
      return fp !== this.credentialFingerprint;
    } catch (err) {
      console.warn("[DevinAccountRpc] 检查凭据轮换失败:", err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  send(m: RpcData) {
    this.inner?.send(m);
  }

  async call(method: string, params: RpcData, timeoutMs?: number) {
    if (!this.inner) return Promise.reject(Error("Devin RPC not initialized"));
    try {
      return await this.inner.call(method, params, timeoutMs);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === -32603 || code === "-32603" || isDevinAuthError(err)) {
        if (isDevinAuthError(err)) throw reclassifyDevinAuthError(err, method);
        if (method === "session/new") {
          const auth = await probeDevinAuth(this.entry.command, 2500, this.getAccountEnv()).catch(() => undefined);
          if (!auth?.loggedIn) throw reclassifyDevinAuthError(err, method);
        }
      }
      throw err;
    }
  }

  async close() {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    if (inner) await inner.close();
  }
}

export function createNativeAccountRpc(
  provider: NativeVaultProvider,
  params: {
    entry: Entry;
    cwd: string;
    dir: string;
    receive: (m: RpcData) => void;
    exit: () => void;
    env: NodeJS.ProcessEnv;
    ownGatewayUrl?: string;
    accountId?: string;
    onResolvedAccount?: (accountId: string) => void;
  },
): SessionRpc {
  const opts = params.onResolvedAccount ? { onResolvedAccount: params.onResolvedAccount } : undefined;
  if (provider === "devin") {
    return new DevinAccountRpc(
      params.entry,
      params.cwd,
      params.dir,
      params.receive,
      params.exit,
      params.env,
      params.ownGatewayUrl,
      params.accountId,
      opts,
    );
  }
  if (provider === "factory") {
    return new FactoryAccountRpc(
      params.entry,
      params.cwd,
      params.dir,
      params.receive,
      params.exit,
      params.env,
      params.ownGatewayUrl,
      params.accountId,
      opts,
    );
  }
  return new CursorAccountRpc(
    params.entry,
    params.cwd,
    params.dir,
    params.receive,
    params.exit,
    params.env,
    params.ownGatewayUrl,
    params.accountId,
    opts,
  );
}
