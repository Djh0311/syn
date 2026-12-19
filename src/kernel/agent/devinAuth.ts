import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { publicField } from "../../adapters/legacy-magpie/liveFeed";
import type { Entry } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { httpError } from "../db";
import type { SessionRpc } from "./types";

const execFileAsync = promisify(execFile);

const preparedDevinHomeSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("devin"),
  accountId: z.string().min(1),
  xdgDataHome: z.string().min(1),
  xdgConfigHome: z.string().min(1),
});

export type PreparedDevinHome = z.infer<typeof preparedDevinHomeSchema>;

export interface DevinAuthStatus {
  loggedIn: boolean;
  email?: string;
  tier?: string;
}

export function parseDevinAuthStatusOutput(stdout: string): DevinAuthStatus {
  const loggedIn = /\blogged in\b/i.test(stdout) && !/\bnot logged in\b/i.test(stdout);
  const emailMatch = stdout.match(/^\s*Email:\s*([^\s\r\n]+@[^\s\r\n]+)\s*$/im);
  const tierMatch = stdout.match(/^\s*Tier:\s*([^\r\n]+?)\s*$/im);
  const email = emailMatch?.[1] ? publicField(emailMatch[1]) : undefined;
  const tier = tierMatch?.[1] ? publicField(tierMatch[1]) : undefined;
  return {
    loggedIn,
    ...(email ? { email } : {}),
    ...(tier ? { tier } : {}),
  };
}

export async function probeDevinAuth(command: string, timeoutMs = 6000): Promise<DevinAuthStatus> {
  if (!command?.trim()) return { loggedIn: false };
  try {
    const { stdout } = await execFileAsync(command, ["auth", "status", "--process-model", "in-process"], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return parseDevinAuthStatusOutput(String(stdout ?? ""));
  } catch {
    return { loggedIn: false };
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
      const prepared = await prepareDevinHomeForAccount(this.ownGatewayUrl, this.accountId);
      if (this.closed) throw Error("RPC closed");
      const isolatedEntry: Entry = {
        ...this.entry,
        args: withDevinInProcessArgs(this.entry.args),
      };
      this.inner = new Rpc(isolatedEntry, this.cwd, this.dir, this.receive, this.exit, {
        ...this.env,
        XDG_DATA_HOME: prepared.xdgDataHome,
        XDG_CONFIG_HOME: prepared.xdgConfigHome,
      });
    }
    return this.inner.init();
  }

  send(m: RpcData) {
    this.inner?.send(m);
  }

  call(method: string, params: RpcData, timeoutMs?: number) {
    if (!this.inner) return Promise.reject(Error("Devin RPC not initialized"));
    return this.inner.call(method, params, timeoutMs);
  }

  async close() {
    this.closed = true;
    const inner = this.inner;
    this.inner = undefined;
    if (inner) await inner.close();
  }
}
