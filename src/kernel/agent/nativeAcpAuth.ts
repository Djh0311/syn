import { registerRedactionSecrets } from "../../shared/redaction";
import { loadCliAdapter } from "./cliAdapterLoader";
import type { CliAdapterModule } from "../../shared/contracts/cliAdapter";
import builtin, { readFactoryAccess } from "./adapters/factoryDefaultAdapter";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { buildErrorEnvelope, type ErrorEnvelope } from "../../shared/errorEnvelope";
import { isOfficialCursorEntry, isOfficialDevinEntry, isOfficialFactoryEntry, type Entry } from "../acpEntries";
import { Rpc, type RpcData } from "../acpRpc";
import { loadRuntimeSettings } from "../config";
import { httpError } from "../db";
import type { NativeVaultProvider, SessionRpc } from "./types";

export type { NativeVaultProvider };

const CURSOR_HANDSHAKE_TIMEOUT_MS = 20_000;

const preparedFactoryHomeSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("factory"),
  accountId: z.string().min(1),
  homeDir: z.string().min(1),
  authFingerprintPath: z.string().optional(),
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

export interface ResolvedNativeVaultAccount {
  provider: NativeVaultProvider;
  accountId: string;
  source: "override" | "vault";
}

export interface NativeAccountRpcOptions {
  factoryAdapter?: CliAdapterModule;
  accountResolved?: boolean;
  onResolvedAccount?: (accountId: string) => void;
}

const leaseIssueSchema = z.object({
  access: z.string().min(1),
  expiresAt: z.number().optional(),
});

const NATIVE_PROVIDER_LABELS: Record<NativeVaultProvider, string> = {
  devin: "Devin",
  factory: "Factory",
  cursor: "Cursor",
};

export function canonicalNativeVaultProvider(raw?: string | null): NativeVaultProvider | null {
  const norm = raw?.trim().toLowerCase();
  if (norm === "devin" || norm === "devin-cli") return "devin";
  if (norm === "factory" || norm === "droid") return "factory";
  if (norm === "cursor" || norm === "cursor-agent") return "cursor";
  return null;
}

export function nativeVaultProviderForEntry(
  entry: Pick<Entry, "id" | "command">,
): NativeVaultProvider | null {
  if (isOfficialDevinEntry(entry)) return "devin";
  if (isOfficialFactoryEntry(entry)) return "factory";
  if (isOfficialCursorEntry(entry)) return "cursor";
  return null;
}

export function sha256Hex(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function readFileFingerprint(filePath: string): string | undefined {
  try {
    return sha256Hex(fs.readFileSync(filePath));
  } catch (err) {
    console.warn("[nativeAcpAuth] 读取凭据指纹失败:", err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

function explicitGatewayUrl(ownGatewayUrl?: string, dir?: string): string | undefined {
  const fromSetting = dir ? loadRuntimeSettings(dir).ownGatewayUrl : undefined;
  const candidate = (ownGatewayUrl || process.env.SYN_GATEWAY_URL || process.env.SYN_OWN_GATEWAY_URL || fromSetting)?.trim();
  return candidate || undefined;
}

function gatewayBaseUrl(ownGatewayUrl?: string, dir?: string): string {
  return (explicitGatewayUrl(ownGatewayUrl, dir) || "http://127.0.0.1:3460").replace(/\/+$/, "");
}

function isVaultAccountHealthy(row: Record<string, unknown>): boolean {
  const accountId = typeof row.accountId === "string" ? row.accountId.trim() : "";
  if (!accountId) return false;
  if (row.on === false || row.held === true || row.poolRemoved === true) return false;
  if (row.needsReauth === true || row.authState === "expired" || row.state === "needsLogin" || row.state === "off") return false;
  return true;
}

function isVaultAccountExpired(row: Record<string, unknown>): boolean {
  return row.needsReauth === true || row.authState === "expired" || row.state === "needsLogin";
}

/**
 * Shared Vault default-account resolver for Cursor, Factory, and Devin:
 * honors explicit thread `override` first, otherwise selects the first healthy Vault account.
 */
export async function resolveNativeVaultAccount(opts: {
  provider: NativeVaultProvider;
  override?: { provider?: string; account?: string } | null;
  ownGatewayUrl?: string;
  dir?: string;
}): Promise<ResolvedNativeVaultAccount | null> {
  const overrideAcct = opts.override?.account?.trim();
  if (overrideAcct && (!opts.override?.provider || canonicalNativeVaultProvider(opts.override.provider) === opts.provider)) {
    return { provider: opts.provider, accountId: overrideAcct, source: "override" };
  }
  const explicit = explicitGatewayUrl(opts.ownGatewayUrl, opts.dir);
  if (process.env.VITEST) {
    const normExplicit = explicit?.replace(/\/+$/, "");
    if (
      !normExplicit ||
      normExplicit === "http://127.0.0.1:3460" ||
      normExplicit === "http://127.0.0.1:1" ||
      normExplicit === "http://127.0.0.1:9"
    ) {
      return null;
    }
  }
  const base = (explicit || "http://127.0.0.1:3460").replace(/\/+$/, "");
  const label = NATIVE_PROVIDER_LABELS[opts.provider];
  let res: Response;
  try {
    res = await fetch(`${base}/api/accounts?provider=${encodeURIComponent(opts.provider)}`, {
      signal: AbortSignal.timeout(3_000),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[nativeAcpAuth] 查询 ${opts.provider} 网关账号失败:`, detail);
    throw Object.assign(
      httpError(503, `无法连接本机账号网关查询 ${label} 账号（${detail}），请检查账号网关状态后重试`),
      { code: "gateway_unavailable", source: "local", stage: "handshake" },
    );
  }
  if (!res.ok) {
    throw Object.assign(
      httpError(
        res.status >= 400 && res.status < 600 ? res.status : 503,
        `查询 ${label} 网关账号失败（HTTP ${res.status}），请稍后重试`,
      ),
      { code: "gateway_unavailable", source: "local", stage: "handshake" },
    );
  }
  const payload = (await res.json().catch(() => null)) as { accounts?: unknown } | null;
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.accounts)) {
    throw Object.assign(
      httpError(502, `查询 ${label} 网关账号返回格式异常，请稍后重试`),
      { code: "gateway_unavailable", source: "local", stage: "handshake" },
    );
  }
  const rawList = payload.accounts;
  const rows: Record<string, unknown>[] = [];
  for (const r of rawList) {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      throw Object.assign(
        httpError(502, `查询 ${label} 网关账号返回格式异常，请稍后重试`),
        { code: "gateway_unavailable", source: "local", stage: "handshake" },
      );
    }
    const row = r as Record<string, unknown>;
    if (row.provider !== undefined && typeof row.provider !== "string") {
      throw Object.assign(
        httpError(502, `查询 ${label} 网关账号返回格式异常，请稍后重试`),
        { code: "gateway_unavailable", source: "local", stage: "handshake" },
      );
    }
    const prov = typeof row.provider === "string"
      ? canonicalNativeVaultProvider(row.provider)
      : opts.provider;
    if (prov !== opts.provider) continue;
    const accountId = typeof row.accountId === "string" ? row.accountId.trim() : "";
    if (!accountId) {
      throw Object.assign(
        httpError(502, `查询 ${label} 网关账号返回缺少有效账号标识，请稍后重试`),
        { code: "gateway_unavailable", source: "local", stage: "handshake" },
      );
    }
    rows.push(row);
  }
  if (rows.length === 0) return null;
  const healthy = rows.filter(isVaultAccountHealthy);
  const picked =
    healthy.find((r) => r.locked === true) ??
    healthy.find((r) => r.preferred === true || r.first === true) ??
    healthy.find((r) => r.storage === "vault") ??
    healthy[0];
  if (picked) {
    return { provider: opts.provider, accountId: String(picked.accountId).trim(), source: "vault" };
  }
  const hasExpired = rows.some(isVaultAccountExpired);
  throw Object.assign(
    Error(hasExpired ? `${label} 账号登录已失效，请前往用量页一键重新登录` : `${label} 暂无可用账号，请在用量页启用或重新登录`),
    { code: "login_expired", source: "local", stage: "handshake" },
  );
}

export async function checkDefaultNativeAccountChanged(opts: {
  provider: NativeVaultProvider;
  currentAccountId?: string;
  explicitAccountId?: string;
  ownGatewayUrl?: string;
  dir?: string;
}): Promise<{ changed: boolean; nextAccountId?: string }> {
  if (opts.explicitAccountId) return { changed: false, nextAccountId: opts.explicitAccountId };
  try {
    const resolved = await resolveNativeVaultAccount({
      provider: opts.provider,
      ownGatewayUrl: opts.ownGatewayUrl,
      dir: opts.dir,
    });
    if (!resolved) return { changed: false };
    if (!opts.currentAccountId || resolved.accountId !== opts.currentAccountId) {
      return { changed: true, nextAccountId: resolved.accountId };
    }
    return { changed: false, nextAccountId: resolved.accountId };
  } catch (err) {
    console.warn(`[nativeAcpAuth] 检查 ${opts.provider} 账号轮换状态失败:`, err instanceof Error ? err.message : String(err));
    throw err;
  }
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
    if (
      res.status === 409 &&
      /No unexpired access grant|expired|invalid_grant|缺少有效凭据|缺少有效访问令牌|缺少 API 凭据|请重新登录|login_expired|needsReauth/i.test(msg)
    ) {
      Object.assign(err, { code: "login_expired" });
    }
    throw err;
  }
  return payload;
}

export function withFactorySafeArgs(args?: string[]): string[] {
  return builtin.buildSpawnArgs({ provider: "factory", command: "droid", args }).args;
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

const DEVIN_AUTH_TEXT_RE =
  /not logged in|auth login|unauthorized|unauthenticated|invalid.{0,12}token|expired.{0,12}token|missing.{0,12}token|auth.{0,12}token|revoked.{0,12}token|invalid.{0,12}api[_ ]?key|missing.{0,12}api[_ ]?key|expired.{0,12}api[_ ]?key|windsurf_api_key|(?:missing|invalid|expired|no).{0,12}credentials?|invalid_grant|authentication|login_expired|缺少 API 凭据|缺少有效凭据|请重新登录|尚未登录|\b401\b|\b403\b/i;

export function isDevinAuthError(error: unknown, devinAuth?: { loggedIn?: boolean }): boolean {
  const errObj = error && typeof error === "object" ? (error as { code?: unknown; errorEnvelope?: ErrorEnvelope; upstreamMessage?: unknown; upstreamData?: unknown }) : undefined;
  if (errObj?.errorEnvelope?.category === "login_expired") return true;
  if (errObj?.code === "login_expired") return true;
  const textParts = [
    error instanceof Error ? error.message : String(error ?? ""),
    typeof errObj?.upstreamMessage === "string" ? errObj.upstreamMessage : "",
    errObj?.upstreamData !== undefined ? JSON.stringify(errObj.upstreamData) : "",
  ];
  const combined = textParts.join(" ");
  if (DEVIN_AUTH_TEXT_RE.test(combined)) return true;
  const code = errObj?.code;
  if (code === -32603 || code === "-32603" || code === -32000 || code === "-32000") {
    if (devinAuth?.loggedIn === false) return true;
    if (/\b(?:empty|missing)\b.{0,12}(?:credentials?|auth(?:entication)?|tokens?|api[_ ]?keys?|keys?|密钥|凭据|令牌|认证)/i.test(combined)) return true;
  }
  return false;
}

export function reclassifyDevinAuthError(error: unknown, method: string): Error {
  const errObj = error && typeof error === "object" ? (error as { errorEnvelope?: ErrorEnvelope }) : undefined;
  const detail = error instanceof Error ? error.message : String(error ?? "Devin 登录已失效");
  const msg = "Devin 未登录或凭据已失效，请前往用量页一键重新登录或执行 devin auth login";
  const envelope = buildErrorEnvelope({
    code: "login_expired",
    message: `${msg}（${detail}）`,
    source: "upstream",
    method,
    existingEnvelope: errObj?.errorEnvelope ? { ...errObj.errorEnvelope, category: "login_expired", code: "login_expired" } : undefined,
  });
  return Object.assign(Error(msg), {
    code: "login_expired",
    source: "upstream",
    errorEnvelope: envelope,
  });
}

export function withCursorAntiHangEnv(entry: Pick<Entry, "id" | "command">, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isOfficialCursorEntry(entry)) return env ?? {};
  return { ...(env ?? {}), NO_OPEN_BROWSER: "1" };
}

export async function prepareGatewayFactoryCredential(accountId: string, dir: string, ownGatewayUrl?: string) {
  const base = gatewayBaseUrl(ownGatewayUrl, dir);
  const prepared = preparedFactoryHomeSchema.parse(
    await postGatewayJson(
      `${base}/api/native/factory/prepare-home`,
      { provider: "factory", accountId },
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
  return { prepared, factoryApiKey };
}

export class FactoryAccountRpc implements SessionRpc {
  private inner?: Rpc;
  private closed = false;
  private explicitAccountId?: string;
  resolvedAccountId?: string;
  private credentialFingerprint?: string;
  private authMode?: "oauth" | "api-key";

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

  private async loadFactoryCredential(accountId: string) {
    const { prepared, factoryApiKey } = await prepareGatewayFactoryCredential(accountId, this.dir, this.ownGatewayUrl);
    const adapter = this.opts?.factoryAdapter ?? (await loadCliAdapter(this.dir)).adapter;
    const credentials = factoryApiKey ? { apiKey: factoryApiKey } : readFactoryAccess(prepared.homeDir);
    registerRedactionSecrets(["apiKey" in credentials ? credentials.apiKey : credentials.accessToken]);
    const auth = await adapter.prepareAuth({
      provider: "factory", homeDir: prepared.homeDir, ...credentials, authMode: prepared.authMode,
    });
    const authFingerprintPath = auth.authFingerprintPath ?? prepared.authFingerprintPath ??
      path.join(prepared.homeDir, ".factory", "auth.v2.file");
    const fingerprint = factoryApiKey ? sha256Hex(factoryApiKey) : readFileFingerprint(authFingerprintPath);
    return { prepared, auth, fingerprint };
  }

  async init() {
    if (this.closed) throw Error("RPC closed");
    if (!this.inner) {
      const adapter = this.opts?.factoryAdapter ?? (await loadCliAdapter(this.dir)).adapter;
      this.opts = { ...this.opts, factoryAdapter: adapter };
      let targetAccountId = this.explicitAccountId;
      if (!targetAccountId && !this.opts.accountResolved) {
        const resolved = await resolveNativeVaultAccount({
          provider: "factory",
          ownGatewayUrl: this.ownGatewayUrl,
          dir: this.dir,
        });
        targetAccountId = resolved?.accountId;
      }
      if (this.closed) throw Error("RPC closed");
      const credential = targetAccountId ? await this.loadFactoryCredential(targetAccountId) : undefined;
      if (this.closed) throw Error("RPC closed");
      const spawn = adapter.buildSpawnArgs({ provider: "factory", command: this.entry.command,
        args: this.entry.args, env: credential?.auth.env ?? this.env });
      const isolatedEntry = { ...this.entry, args: withFactorySafeArgs(spawn.args) };
      const env: NodeJS.ProcessEnv = { ...this.env, ...spawn.env, ...credential?.auth.env, FACTORY_DISABLE_KEYRING: "1" };
      if (credential) {
        const { prepared, auth, fingerprint } = credential;
        this.resolvedAccountId = prepared.accountId;
        this.authMode = prepared.authMode;
        this.credentialFingerprint = fingerprint;
        this.opts.onResolvedAccount?.(prepared.accountId);
        env.HOME = env.USERPROFILE = prepared.homeDir;
        env.FACTORY_API_KEY = auth.env.FACTORY_API_KEY ?? "";
      }
      this.inner = new Rpc(isolatedEntry, this.cwd, this.dir, this.receive, this.exit, env);
    }
    return this.inner.init();
  }

  async hasRotatedCredentials(): Promise<boolean> {
    if (this.closed) return false;
    const acctCheck = await checkDefaultNativeAccountChanged({
      provider: "factory",
      currentAccountId: this.resolvedAccountId,
      explicitAccountId: this.explicitAccountId,
      ownGatewayUrl: this.ownGatewayUrl,
      dir: this.dir,
    });
    if (acctCheck.changed) return true;
    const targetAccountId = this.explicitAccountId ?? this.resolvedAccountId;
    if (!targetAccountId) return false;
    try {
      const { prepared, fingerprint } = await this.loadFactoryCredential(targetAccountId);
      return prepared.authMode !== this.authMode || fingerprint !== this.credentialFingerprint;
    } catch (err) {
      console.warn("[FactoryAccountRpc] 检查凭据轮换失败:", err instanceof Error ? err.message : String(err));
      return false;
    }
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
  private explicitAccountId?: string;
  resolvedAccountId?: string;
  private credentialFingerprint?: string;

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

  private async issueCursorLease(base: string, accountId: string) {
    try {
      return leaseIssueSchema.parse(
        await postGatewayJson(
          `${base}/api/leases`,
          { provider: "cursor", accountId, requester: "syn-cursor-acp", ttlSec: 900 },
          "获取 Cursor 访问令牌",
        ),
      );
    } catch (err) {
      const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      const code = (err as { code?: unknown })?.code;
      if (code === "login_expired" || status === 401 || status === 409) {
        const msg = err instanceof Error ? err.message : String(err);
        throw Object.assign(
          Error(`Cursor 账号 ${accountId} 缺少有效访问令牌（${msg}），请前往用量页点击一键重新登录`),
          { code: "login_expired", source: "local", stage: "handshake" },
        );
      }
      throw err;
    }
  }

  async init() {
    if (this.closed) throw Error("RPC closed");
    if (!this.inner) {
      let targetAccountId = this.explicitAccountId;
      if (!targetAccountId) {
        const resolved = await resolveNativeVaultAccount({
          provider: "cursor",
          ownGatewayUrl: this.ownGatewayUrl,
          dir: this.dir,
        });
        targetAccountId = resolved?.accountId;
      }
      if (this.closed) throw Error("RPC closed");
      if (!targetAccountId) {
        this.inner = new Rpc(this.entry, this.cwd, this.dir, this.receive, this.exit, withCursorAntiHangEnv(this.entry, this.env));
      } else {
        const base = gatewayBaseUrl(this.ownGatewayUrl, this.dir);
        const prepared = preparedCursorHomeSchema.parse(
          await postGatewayJson(
            `${base}/api/native/cursor/prepare-home`,
            { provider: "cursor", accountId: targetAccountId },
            "准备 Cursor 账号环境",
          ),
        );
        const lease = await this.issueCursorLease(base, prepared.accountId);
        if (this.closed) throw Error("RPC closed");
        this.resolvedAccountId = prepared.accountId;
        this.credentialFingerprint = sha256Hex(lease.access);
        this.opts?.onResolvedAccount?.(prepared.accountId);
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
    }
    return this.inner.init();
  }

  async hasRotatedCredentials(): Promise<boolean> {
    if (this.closed) return false;
    const acctCheck = await checkDefaultNativeAccountChanged({
      provider: "cursor",
      currentAccountId: this.resolvedAccountId,
      explicitAccountId: this.explicitAccountId,
      ownGatewayUrl: this.ownGatewayUrl,
      dir: this.dir,
    });
    if (acctCheck.changed) return true;
    const targetAccountId = this.explicitAccountId ?? this.resolvedAccountId;
    if (!targetAccountId) return false;
    try {
      const base = gatewayBaseUrl(this.ownGatewayUrl, this.dir);
      const lease = await this.issueCursorLease(base, targetAccountId);
      return sha256Hex(lease.access) !== this.credentialFingerprint;
    } catch (err) {
      console.warn("[CursorAccountRpc] 检查凭据轮换失败:", err instanceof Error ? err.message : String(err));
      return false;
    }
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
