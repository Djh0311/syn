import fs from "node:fs";
import { join } from "node:path";
import * as P from "../../shared/protocol";
import { buildErrorEnvelope, CONFLICT_ERROR_CODES, type StructuredConflictCode } from "../../shared/errorEnvelope";
import { readProtectedFile } from "../../infra/secretStore";
import { redactSecrets } from "../../shared/redaction";
import { guardAccount } from "../../infra/gateway/redlineGate";
import { authorizeAccountForget, assertAccountTarget } from "../gavelGate";
import { filterTombstoned, readTombstones } from "../../adapters/legacy-magpie/tombstones";
import { canonicalAgent, isAccountAutoSwitchExcluded, readSelector } from "../../infra/gateway/selector";
import { fail, serialize } from "../../infra/gateway/storage";
import { z } from "zod";
import {
  AcpModelDescriptor,
  GatewayMcpConnection,
  GatewayMcpServiceId,
  GatewayMcpOAuthStartResponse,
  GatewayMcpOAuthStatusResponse,
  GatewayMcpUpdateRequest,
  GatewayPluginsStatusResponse,
  GatewayPluginUsageCollectResponse,
  GatewayQuotasResponse,
  GatewayRoutingResponse,
  SetAccountOrderRequest,
  SetRoutingStrategyRequest,
  UpdateModelsRequest,
} from "../../shared/protocol";
import { LENNY_SOURCES } from "../../infra/gateway/quotas";
import { SYN_RENEWABLE_PROVIDERS } from "../../shared/gatewayVaultProtocol";
import type { AccountAdmin, BackendStatus, GatewayBackend } from "./backend";
import { annotateModelCatalog, annotateQuotas, annotateRouting } from "../../infra/gateway/ssot";

function base(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error("账号网关地址无效");
  }
  if (
    url.protocol !== "http:" ||
    ["3425", "3430", "3446"].includes(url.port) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw Error("账号网关需要无凭据的 HTTP 地址");
  return url.origin;
}
export interface CachedMcpToolSnapshot {
  name: string;
  serverId?: string;
  description?: string;
}

export interface GatewayModelCapabilitiesResponse {
  snapshot: P.CapabilitySnapshot;
  contracts?: Record<string, unknown>;
}

const cachedMcpToolRow = z.object({
  name: z.string().min(1),
  serverId: z.string().optional(),
  description: z.string().optional(),
});

export const DEFAULT_OWN_GATEWAY_URL = "http://127.0.0.1:3460";
const statusSchema = z.object({
  ok: z.boolean(),
  port: z.int().positive(),
  mcpPort: z.int().positive().optional(),
  mcpRunning: z.boolean().optional(),
  storageId: z.uuid().optional(),
  selectorMode:z.enum(["magpie","hybrid","own"]).optional(),
  vault: P.GatewayVaultStatus.optional().catch(undefined),
});
export function readGatewayStorageId(dataDir: string): string | undefined {
  try {
    const dir = join(dataDir, "account-gateway");
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const raw = readProtectedFile(join(dir, "storage-id.json"));
    if (raw) return z.uuid().parse(JSON.parse(raw.toString()).storageId);
  } catch { /* An unreadable or invalid local identity never authorizes fallback. */ }
}
const officialClaude = { agent: "claude", email: "Claude Team", alias: "官方直连", canManage: false,
  storage: undefined, poolRemoved: false, preferred: false, locked: false, renewalOwner: "claude-cli", scopeNote: undefined };

const RESET_QUOTA_UNCERTAIN_MESSAGE = "请求超时，可能已生效，请先刷新核对额度，切勿重复消耗";
const UNCERTAIN_TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ABORT_ERR",
  "ERR_ABORTED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "TIMEOUT",
  "GATEWAY_TIMEOUT",
]);
const UNCERTAIN_NETWORK_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "GATEWAY_UNREACHABLE",
  "BAD_GATEWAY",
]);

function classifyUncertainResetQuotaError(error: unknown): { uncertain: boolean; isTimeout: boolean } {
  const rec = (error && typeof error === "object" ? error : {}) as {
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const status = typeof rec.statusCode === "number" ? rec.statusCode : typeof rec.status === "number" ? rec.status : undefined;
  const code = typeof rec.code === "string" ? rec.code.trim().toUpperCase() : "";
  const causeObj = (rec.cause && typeof rec.cause === "object" ? rec.cause : {}) as { code?: unknown; name?: unknown; message?: unknown };
  const causeCode = typeof causeObj.code === "string" ? causeObj.code.trim().toUpperCase() : "";
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
    return { uncertain: false, isTimeout: false };
  }
  if (code === "UPSTREAM_SCHEMA_MISMATCH") {
    return { uncertain: false, isTimeout: false };
  }
  const name = typeof rec.name === "string" ? rec.name : "";
  const causeName = typeof causeObj.name === "string" ? causeObj.name : "";
  const msg = `${typeof rec.message === "string" ? rec.message : ""} ${typeof causeObj.message === "string" ? causeObj.message : ""}`;
  const isTimeout =
    name === "TimeoutError" ||
    name === "AbortError" ||
    causeName === "TimeoutError" ||
    causeName === "AbortError" ||
    status === 504 ||
    status === 408 ||
    UNCERTAIN_TIMEOUT_CODES.has(code) ||
    UNCERTAIN_TIMEOUT_CODES.has(causeCode) ||
    /\btimed?\s*out\b|timeout|aborted/i.test(msg);
  if (isTimeout) return { uncertain: true, isTimeout: true };
  const isNetworkDrop =
    error instanceof TypeError ||
    status === 502 ||
    UNCERTAIN_NETWORK_CODES.has(code) ||
    UNCERTAIN_NETWORK_CODES.has(causeCode) ||
    /fetch failed|terminated|socket|hang up|econnreset|epipe|connection/i.test(msg);
  return { uncertain: isNetworkDrop, isTimeout: false };
}

const VERIFIED_STORAGE_TTL_MS = 120_000;
const ALLOWLISTED_CONFLICT_CODES = new Set<string>(Object.values(CONFLICT_ERROR_CODES));

export class OwnGatewayBackend implements GatewayBackend, AccountAdmin {
  private readonly resetFlights = new Set<string>();
  private storageId?: string;
  private readonly verifiedStorageCache = new Map<string, { storageId: string; expiresAt: number }>();
  lastSnapshotVersion?: string;
  readonly kind = "own";
  readonly gatewayUrl: string;
  readonly mcpUrl: string;
  constructor(
    gatewayUrl = process.env.SYN_OWN_GATEWAY_URL ?? DEFAULT_OWN_GATEWAY_URL,
    mcpUrl = process.env.SYN_OWN_MCP_URL ?? "http://127.0.0.1:3450",
    private includeRegistry = true,
    private readonly dataDir?: string,
    private readonly legacyAdmin?: AccountAdmin,
  ) {
    this.gatewayUrl = base(gatewayUrl);
    this.mcpUrl = base(mcpUrl);
  }
  get usesLocalAccountStore() {
    return !!(this.storageId && this.dataDir && this.storageId === readGatewayStorageId(this.dataDir));
  }
  get accountAdmin() { return this; }
  private boundTarget(storageId: string) { return this.gatewayUrl + " · storageId=" + storageId; }
  get target() { return this.storageId ? this.boundTarget(this.storageId) : this.gatewayUrl; }
  async managedTarget() {
    const storageId = await this.resolveVerifiedStorageId(true);
    return this.boundTarget(storageId);
  }
  private async resolveVerifiedStorageId(fresh = false): Promise<string> {
    const active = this.gatewayUrl;
    if (!fresh) {
      const cached = this.verifiedStorageCache.get(active);
      if (cached && cached.expiresAt > Date.now()) {
        this.storageId = cached.storageId;
        return cached.storageId;
      }
    }
    const { storageId } = await this.probeStatus();
    if (!storageId) fail("无法验证账号网关实例：" + active, 409);
    return storageId;
  }
  private async fetchJsonOnce(
    path: string,
    body: unknown,
    targetHost: string,
    signal: AbortSignal,
    method: string,
    storageId?: string,
  ) {
    const response = await fetch(targetHost + path, {
      method,
      signal,
      redirect: "error",
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(storageId && { "X-Syn-Storage-Id": storageId }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const errBody = await response.json().catch(() => null);
      const code = errBody?.code ?? errBody?.error?.code;
      const hint = errBody?.hint ?? errBody?.error?.hint;
      const rawMessage = errBody?.message ?? errBody?.error?.message ?? errBody?.error;
      const safeLine =
        typeof rawMessage === "string"
          ? redactSecrets(rawMessage.split(/\r?\n/, 1)[0]?.trim() ?? "").slice(0, 480)
          : "";
      if (response.status === 409 && typeof rawMessage === "string" && /storage changed/i.test(rawMessage)) {
        this.verifiedStorageCache.delete(targetHost);
        this.storageId = undefined;
      }
      throw Object.assign(
        Error(safeLine || "账号网关请求失败 HTTP " + response.status),
        {
          status: response.status,
          statusCode: response.status,
          ...(typeof code === "string" ? { code } : {}),
          ...(typeof hint === "string" ? { hint } : {}),
        },
      );
    }
    return response.json();
  }
  private async json(
    path: string,
    body?: unknown,
    host = this.gatewayUrl,
    signal?: AbortSignal,
    method = body === undefined ? "GET" : "POST",
    storageId?: string,
  ) {
    const effectiveSignal =
      signal ?? AbortSignal.timeout(body === undefined ? 5000 : 8000);
    return await this.fetchJsonOnce(path, body, host, effectiveSignal, method, storageId);
  }
  /**
   * Probes the OS-managed `syn-account-gateway` service (`/status`).
   * The kernel intentionally never spawns or auto-starts the gateway daemon;
   * lifecycle management belongs strictly to the host OS service supervisor.
   */
  async probeStatus(): Promise<BackendStatus> {
    const activeHost = this.gatewayUrl;
    try {
      const s = statusSchema.parse(
        await this.fetchJsonOnce(
          "/status",
          undefined,
          activeHost,
          AbortSignal.timeout(5000),
          "GET",
        ),
      );
      this.storageId = s.ok ? s.storageId : undefined;
      if (s.ok && s.storageId) {
        this.verifiedStorageCache.set(activeHost, {
          storageId: s.storageId,
          expiresAt: Date.now() + VERIFIED_STORAGE_TTL_MS,
        });
      }
      return {
        running: s.ok,
        port: s.port,
        mcpRunning: s.mcpRunning,
        mcpPort: s.mcpPort,
        storageId: this.storageId,
        selectorMode:s.selectorMode,
        vault: s.vault,
      };
    } catch {
      this.storageId = undefined;
      return {
        running: false,
        port: Number(new URL(activeHost).port || 80),
        detail: "自有账号网关服务未运行（由系统服务托管，内核不自动拉起），请检查 syn-account-gateway 状态",
      };
    }
  }
  /**
   * Retained for `GatewayBackend` interface compatibility. Only probes the
   * OS-managed `syn-account-gateway` service and never spawns a local process.
   */
  ensureRunning() {
    return this.probeStatus();
  }
  async getEnabledLennyModels() {
    const data = await this.json("/api/models/enabled");
    if (typeof data?.snapshotVersion === "string" && data.snapshotVersion.trim()) {
      this.lastSnapshotVersion = data.snapshotVersion.trim();
    }
    if (data?.models === null) return null;
    const rawModels = data?.models ?? data;
    const cleanedModels = Array.isArray(rawModels)
      ? rawModels.map((row) => {
          if (!row || typeof row !== "object") return row;
          const m = { ...(row as Record<string, unknown>) };
          for (const key of ["description", "group", "vendor", "familyId", "familyName", "variantEffort", "defaultEffort", "snapshotVersion", "capabilitySource", "protocol"]) {
            if (m[key] === null || (typeof m[key] === "string" && !m[key].trim())) delete m[key];
          }
          if (m.lennyMeta === null) delete m.lennyMeta;
          if (m.isApiKeyModel === null) delete m.isApiKeyModel;
          if (m.efforts === null) delete m.efforts;
          if (m.supportsImages === null) delete m.supportsImages;
          return m;
        })
      : rawModels;
    return annotateModelCatalog(
      AcpModelDescriptor.array().parse(cleanedModels),
    );
  }
  async getQuotas() {
    const q = GatewayQuotasResponse.parse(await this.json("/api/quotas"));
    return { ...q, sources: annotateQuotas(q.sources) };
  }
  async getModelCapabilities(signal?: AbortSignal): Promise<GatewayModelCapabilitiesResponse | null> {
    const timeout = AbortSignal.timeout(3000);
    const effective = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const data = await this.json("/api/capabilities", undefined, this.gatewayUrl, effective);
      const parsed = P.CapabilitySnapshot.safeParse(data?.snapshot);
      if (!parsed.success) return null;
      const contracts =
        data?.contracts && typeof data.contracts === "object" && !Array.isArray(data.contracts)
          ? (data.contracts as Record<string, unknown>)
          : undefined;
      return { snapshot: parsed.data, ...(contracts ? { contracts } : {}) };
    } catch (error) {
      console.warn("[OwnGateway] 读取模型能力快照失败:", error);
      return null;
    }
  }
  private async readCachedMcpTools(host: string, signal: AbortSignal): Promise<CachedMcpToolSnapshot[]> {
    const data = await this.json("/api/mcp/connections", undefined, host, signal);
    const raw = data?.cachedTools;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item) => {
      const parsed = cachedMcpToolRow.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  }
  async listCachedMcpTools(signal?: AbortSignal): Promise<CachedMcpToolSnapshot[]> {
    const timeout = AbortSignal.timeout(3000);
    const effective = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (this.mcpUrl !== this.gatewayUrl) {
      try {
        return await this.readCachedMcpTools(this.mcpUrl, effective);
      } catch {
        /* Older daemons host the MCP registry on the gateway. */
      }
    }
    try {
      return await this.readCachedMcpTools(this.gatewayUrl, effective);
    } catch (error) {
      console.warn("[OwnGateway] 读取缓存 MCP 工具失败:", error);
      return [];
    }
  }
  async readMcp(host = this.mcpUrl, signal = AbortSignal.timeout(3000)) {
    const data = await this.json(
      "/api/mcp/connections",
      undefined,
      host,
      signal,
    );
    return z.array(z.unknown()).parse(data?.connections ?? data?.mcpConnections ?? data).map(P.gatewayConnectionRow);
  }
  async listMcpConnections() {
    const signal = AbortSignal.timeout(5000);
    if (this.mcpUrl !== this.gatewayUrl) {
      try {
        return await this.readMcp(this.mcpUrl, AbortSignal.timeout(3000));
      } catch {
        /* Older daemons host the registry on the gateway. */
      }
    }
    return this.readMcp(this.gatewayUrl, signal);
  }
  private async control<T>(host: string, route: string, method: string, output: z.ZodType<T>, body?: unknown, timeoutMs = 30000, storageId?: string) {
    let parsedJson: unknown;
    try {
      parsedJson = await this.json(route, body, host, AbortSignal.timeout(timeoutMs), method, storageId);
    } catch (error) {
      const errObj = error as {
        status?: number;
        statusCode?: number;
        code?: string;
        hint?: string;
        errorEnvelope?: unknown;
      };
      const status = errObj?.status ?? errObj?.statusCode;
      const code = errObj?.code;
      const hint = errObj?.hint;
      const rawMsg = error instanceof Error ? redactSecrets(error.message).trim() : "";
      if (status === 404) {
        throw Object.assign(new Error(rawMsg || "该网关服务不存在或不支持此接口"), {
          status: 404,
          statusCode: 404,
          ...(typeof code === "string" ? { code } : {}),
          ...(typeof hint === "string" ? { hint } : {}),
          ...(errObj.errorEnvelope ? { errorEnvelope: errObj.errorEnvelope } : {}),
        });
      }
      if (status === 409) {
        const defaultMsg =
          code === CONFLICT_ERROR_CODES.MIGRATION_PENDING
            ? "请升级 Syn 选号策略补丁后再保存"
            : "当前服务状态冲突，请刷新后重试";
        throw Object.assign(new Error((rawMsg && rawMsg.length <= 480 ? rawMsg : "") || defaultMsg), {
          status: 409,
          statusCode: 409,
          ...(typeof code === "string" ? { code } : {}),
          ...(typeof hint === "string" ? { hint } : {}),
          ...(errObj.errorEnvelope ? { errorEnvelope: errObj.errorEnvelope } : {}),
        });
      }
      if (status === 501) {
        throw Object.assign(new Error(rawMsg || "当前自有网关版本不支持此操作"), {
          status: 501,
          statusCode: 501,
          ...(typeof code === "string" ? { code } : {}),
        });
      }
      if (status === 400 || status === 403 || status === 422 || status === 428 || status === 429) {
        throw Object.assign(new Error((rawMsg && rawMsg.length <= 480 ? rawMsg : "") || `账号网关拒绝了请求 HTTP ${status}`), {
          status,
          statusCode: status,
          ...(typeof code === "string" ? { code } : {}),
          ...(typeof hint === "string" ? { hint } : {}),
          ...(errObj.errorEnvelope ? { errorEnvelope: errObj.errorEnvelope } : {}),
        });
      }
      if (status && status >= 400 && status <= 599) {
        throw Object.assign(new Error((rawMsg && rawMsg.length <= 480 ? rawMsg : "") || "账号网关请求失败 HTTP " + status), {
          status,
          statusCode: status,
          ...(typeof code === "string" ? { code } : {}),
          ...(typeof hint === "string" ? { hint } : {}),
          ...(errObj.errorEnvelope ? { errorEnvelope: errObj.errorEnvelope } : {}),
        });
      }
      throw error;
    }
    const result = output.safeParse(parsedJson);
    if (result.success) return result.data;
    console.warn("[OwnGateway] 响应 schema 不匹配:", route, result.error.issues.slice(0, 3));
    throw Object.assign(new Error("账号网关返回格式不匹配"), {
      status: 502,
      statusCode: 502,
      code: "UPSTREAM_SCHEMA_MISMATCH",
    });
  }
  getVaultStatus() { return this.control(this.gatewayUrl, "/api/vault/status", "GET", P.GatewayVaultStatus); }
  listLeases() { return this.control(this.gatewayUrl, "/api/leases", "GET", P.GatewayLeasesResponse); }
  exportSync() { return this.control(this.gatewayUrl, "/api/sync/export", "GET", P.GatewaySyncBundle); }
  applySync(bundle: P.GatewaySyncBundle, storageId: string) {
    return this.control(this.gatewayUrl, "/api/sync/apply", "POST", P.GatewaySyncApplyResponse, { bundle, storageId });
  }
  undoSync(undoId: string, storageId: string) {
    return this.control(this.gatewayUrl, "/api/sync/undo", "POST", P.GatewaySyncApplyResponse, { undoId, storageId });
  }
  migrateAccount(input: z.infer<typeof P.GatewayMigrationRequest>, storageId: string) {
    return this.control(this.gatewayUrl, "/api/accounts/migrate", "POST", P.GatewayMigrationResponse, input, 30000, storageId);
  }
  verifyAccountMigration(input: z.infer<typeof P.GatewayNativeIdentity>) {
    return this.control(this.gatewayUrl, "/api/accounts/migrate/verify", "POST", P.GatewayMigrationVerifyResponse, input);
  }
  rollbackAccount(input: z.infer<typeof P.GatewayMigrationRollbackRequest>, storageId: string) {
    return this.control(this.gatewayUrl, "/api/accounts/migrate/rollback", "POST", P.GatewayMigrationRollbackResponse, input, 30000, storageId);
  }
  async withAccountTarget<T>(run: (storageId: string, target: string) => Promise<T>, fresh = false) {
    const storageId = await this.resolveVerifiedStorageId(fresh);
    const target = this.boundTarget(storageId);
    assertAccountTarget(target);
    return run(storageId, target);
  }
  private async nativeAccounts(storageId?: string) {
    const { accounts } = await this.control(this.gatewayUrl, "/api/accounts", "GET", P.GatewayNativeAccounts, undefined, 3000, storageId);
    const active = accounts.filter(a => {
      try { guardAccount(a.provider, a.accountId, a); return true; } catch { return false; }
    });
    if (!this.dataDir) return active;
    try {
      const tombstones = readTombstones(this.dataDir);
      return filterTombstoned(tombstones, active, (a) => ({
        provider: a.provider,
        accountId: a.accountId,
        storage: a.storage,
      }));
    } catch {
      return active;
    }
  }
  async listAccounts(): ReturnType<AccountAdmin["listAccounts"]> {
    const rows = await this.nativeAccounts();
    const hasLocalMagpie = rows.some(a => a.storage === "magpie" && a.renewalOwner !== "syn-gateway");
    const legacy = this.legacyAdmin && hasLocalMagpie
      && !!(await this.resolveVerifiedStorageId().catch(() => undefined)) && this.usesLocalAccountStore;
    const pureOwnLocalManage = !this.legacyAdmin;
    const localSelector =
      this.dataDir && this.usesLocalAccountStore
        ? (() => {
            try { return readSelector(this.dataDir); }
            catch (err) {
              console.warn("[OwnGateway] 读取本地选号配置失败:", err instanceof Error ? err.message : String(err));
              return undefined;
            }
          })()
        : undefined;
    const remoteExcluded = localSelector
      ? undefined
      : await this.routingPayload()
          .then((r) => r.autoSwitchExcluded)
          .catch((err) => {
            console.warn("[OwnGateway] 读取远端自动换号配置失败:", err instanceof Error ? err.message : String(err));
            return undefined;
          });
    const excludedKeys = new Set(
      (remoteExcluded ?? []).map(
        (x) => `${canonicalAgent(x.provider.trim().toLowerCase())}:${x.account.trim().toLowerCase()}`,
      ),
    );
    return { error: null, accounts: [...rows.map(a => {
      const canonProvider = canonicalAgent(a.provider.trim().toLowerCase());
      const autoSwitchEnabled = localSelector
        ? !isAccountAutoSwitchExcluded(localSelector, a.provider, a.accountId)
        : !excludedKeys.has(`${canonProvider}:${a.accountId.trim().toLowerCase()}`);
      return { agent: a.provider, email: a.accountId, alias: a.alias ?? null,
        canManage: a.storage === "vault" || a.renewalOwner === "syn-gateway" || !!legacy || (a.storage === "magpie" && pureOwnLocalManage),
        poolRemoved: a.poolRemoved ?? a.on === false, autoSwitchEnabled, preferred: a.preferred === true, locked: a.locked === true, renewalOwner: a.renewalOwner,
        ...(a.nativeRefresh !== undefined ? { nativeRefresh: a.nativeRefresh } : {}),
        ...(a.needsReauth !== undefined ? { needsReauth: a.needsReauth } : {}),
        ...(a.renewalNote !== undefined ? { renewalNote: a.renewalNote } : {}),
        storage: a.storage, cutoverPhase: a.cutoverPhase, scopeNote: undefined };
    }), officialClaude] };
  }
  async getLiveFeed() { return this.control(this.gatewayUrl, "/api/live-feed", "GET", P.GatewayLiveFeed); }
  private legacyForAccounts(storageId: string) {
    if (!this.legacyAdmin || !this.dataDir || storageId !== readGatewayStorageId(this.dataDir)) fail("此操作需要使用同一存储的兼容账号网关", 409);
    return this.legacyAdmin;
  }
  async discoverAccounts(): Promise<P.GatewayCliDiscoveryResponse> {
    return this.withAccountTarget(async storageId =>
      this.control(this.gatewayUrl, "/api/accounts/discover", "GET", P.GatewayCliDiscoveryResponse, undefined, 10000, storageId),
    );
  }
  async loginStatus(id: string, cancel?: boolean) {
    const sid = z.uuid().parse(id);
    return this.withAccountTarget(async storageId =>
      this.control(
        this.gatewayUrl,
        "/api/accounts/login/" + sid + (cancel ? "/cancel" : ""),
        cancel ? "POST" : "GET",
        P.GatewayLoginSession,
        cancel ? {} : undefined,
        15000,
        storageId,
      ),
    );
  }
  async completeLogin(id: string, input: P.GatewayLoginCompleteRequest) {
    const sid = z.uuid().parse(id);
    const body = P.GatewayLoginCompleteRequest.parse(input);
    return this.withAccountTarget(async storageId =>
      this.control(
        this.gatewayUrl,
        "/api/accounts/login/" + sid + "/complete",
        "POST",
        P.GatewayLoginSession,
        body,
        30000,
        storageId,
      ),
    );
  }
  async accountAction(action: P.GatewayAccountAction, input: unknown, gavelTicketId?: string,
    audit?: Parameters<AccountAdmin["accountAction"]>[3]): ReturnType<AccountAdmin["accountAction"]> {
    const parsed = P.GatewayAccountInputs[action].parse(input);
    const provider = canonicalAgent("agent" in parsed ? parsed.agent : parsed.provider);
    const accountId = "email" in parsed ? parsed.email : "account" in parsed ? parsed.account : undefined;
    guardAccount(provider, accountId);
    if (action === "login") {
      const body = P.GatewayAccountInputs.login.parse(parsed);
      return this.withAccountTarget((storageId) =>
        this.control(this.gatewayUrl, "/api/accounts/login", "POST", P.GatewayLoginSession, body, 30000, storageId),
      );
    }
    const resetKey = provider + "/" + accountId?.toLowerCase();
    if (action === "reset-quota") {
      if (this.resetFlights.has(resetKey)) fail("重置卡正在使用中", 409);
      this.resetFlights.add(resetKey);
    }
    return serialize(this.gatewayUrl, () => this.withAccountTarget(async storageId => {
      if (action === "import") {
        const body = P.GatewayAccountInputs.import.parse(parsed);
        return this.control(this.gatewayUrl, "/api/accounts/import", "POST", P.GatewayChangeResponse, body, 30000, storageId);
      }
      if (action === "refresh" && !accountId) {
        // Syn-renewable providers (native + Lenny plugins) collect directly via own gateway;
        // never route them to legacy Magpie where renewal-ownership triggers a 409 deadlock.
        if ((SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(provider))
          return { pluginUsage: await this.collectPluginUsage([provider], undefined, storageId) };
        if (this.legacyAdmin)
          return this.legacyForAccounts(storageId).accountAction(action, parsed, gavelTicketId, audit);
        fail("此来源不支持自有插件额度刷新", 409);
      }
      const rows = await this.nativeAccounts(storageId);
      const account = rows.find(a => a.provider === provider && a.accountId.toLowerCase() === accountId?.toLowerCase());
      if (!account) fail("账号不存在", 404);
      if (action !== "lock" && action !== "delete" && !(action === "pool" && !this.legacyAdmin) && !(action === "preferred" && (["codex","antigravity"].includes(provider) || !this.legacyAdmin)) && account.storage !== "vault" && account.renewalOwner !== "syn-gateway")
        return this.legacyForAccounts(storageId).accountAction(action, parsed, gavelTicketId, audit);
      if (action === "refresh") {
        if (!(SYN_RENEWABLE_PROVIDERS as readonly string[]).includes(provider)) fail("此来源不支持 Syn 额度刷新", 409);
        return { pluginUsage: await this.collectPluginUsage([provider], account.accountId, storageId) };
      }
      if (action === "reset-quota") {
        const p = P.GatewayAccountInputs["reset-quota"].parse(parsed);
        if (provider !== "codex" || !p.cardId?.trim()) fail("原生重置卡需要 cardId 和 Codex 身份，请刷新额度", 409);
        // 桌面弹窗确认（直连路由）或 spend_or_billing 落槌之后才会走到这里。
        try {
          return await this.control(this.gatewayUrl, "/api/accounts/codex/" + encodeURIComponent(account.accountId) + "/reset-credits/consume",
            "POST", z.object({ ok: z.literal(true) }), { cardId: p.cardId, confirmed: true }, 90000, storageId);
        } catch (error) {
          if ([404, 405, 501].includes((error as { statusCode?: number }).statusCode ?? (error as { status?: number }).status ?? 0))
            fail("当前账号尚未接入原生重置卡接口", 409);
          const { uncertain, isTimeout } = classifyUncertainResetQuotaError(error);
          if (uncertain) {
            const httpStatus = isTimeout ? 504 : 502;
            const errCode = isTimeout ? "gateway_timeout" : "gateway_unreachable";
            const errorEnvelope = {
              ...buildErrorEnvelope({
                code: errCode,
                message: RESET_QUOTA_UNCERTAIN_MESSAGE,
                status: httpStatus,
                source: "gateway",
              }),
              action: "inspect" as const,
              retryable: false,
            };
            throw Object.assign(new Error(RESET_QUOTA_UNCERTAIN_MESSAGE), {
              status: httpStatus,
              statusCode: httpStatus,
              code: errCode,
              category: errorEnvelope.category,
              retryable: false,
              errorEnvelope,
            });
          }
          throw error;
        }
      }
      const route = "/api/accounts/" + encodeURIComponent(provider) + "/" + encodeURIComponent(account.accountId);
      const change = async (patch: Record<string, unknown>, expected: Record<string, unknown>) =>
        this.control(this.gatewayUrl, route, "PATCH", P.GatewayNativeAccount, { ...patch, expected }, 30000, storageId);
      if (action === "delete") {
        authorizeAccountForget(gavelTicketId, parsed, true);
        const approval = { ticketId: gavelTicketId, input: parsed, target: this.boundTarget(storageId) };
        return this.control(this.gatewayUrl, route, "DELETE", z.object({ok:z.literal(true)}), approval, 30000, storageId);
      }
      const poolRemoved = account.poolRemoved ?? account.on === false;
      const first = rows.find(a => a.provider === provider && a.preferred)?.accountId ?? null;
      const prevLocked = rows.find(a => a.provider === provider && a.locked)?.accountId ?? null;
      const value = action === "alias" ? account.alias ?? "" : action === "pool" ? poolRemoved : action === "lock" ? prevLocked : first;
      if (audit?.expected && audit.expected.value !== value) fail("账号配置已变化，无法撤销", 409);
      const capture = (undoInput: unknown, after: unknown) => audit?.capture?.({ kind:"custom", section:"gateway-account",
        op:action, input:undoInput, expected:{value:after} });
      const identity = { agent:provider, email:account.accountId };
      if (action === "alias") {
        const p = P.GatewayAccountInputs.alias.parse(parsed);
        if (!p.clear && p.alias === undefined) fail("缺少别名");
        const alias = p.clear ? "" : p.alias ?? "";
        await change({ alias:alias || null }, { alias:account.alias ?? null });
        capture({ ...identity, alias:account.alias ?? "", clear:!account.alias }, alias);
      } else if (action === "pool") {
        const p = P.GatewayAccountInputs.pool.parse(parsed);
        await change({ on:!p.poolRemoved, restoreSelector:!p.poolRemoved && poolRemoved }, { on:account.on !== false });
        capture({ ...identity, poolRemoved }, p.poolRemoved);
      } else if (action === "lock") {
        const p = P.GatewayAccountInputs.lock.parse(parsed);
        if (p.locked && (poolRemoved || account.held)) fail("请先将账号放回号池再锁定", 409);
        await change({ locked: p.locked }, { locked: prevLocked });
        if (p.locked) {
          if (prevLocked && prevLocked.toLowerCase() !== account.accountId.toLowerCase()) {
            capture({ agent: provider, email: prevLocked, locked: true }, account.accountId);
          } else if (!prevLocked) {
            capture({ ...identity, locked: false }, account.accountId);
          }
        } else if (prevLocked && prevLocked.toLowerCase() === account.accountId.toLowerCase()) {
          capture({ ...identity, locked: true }, null);
        }
        if (provider === "antigravity" && p.locked) {
          return { ok: true, warning: "AGY 锁定仅对新开对话生效；进行中的 AGY 对话保持原账号绑定、绝不中途切换" };
        }
      } else {
        if (poolRemoved || account.held) fail("请先将账号放回号池", 409);
        await change({ preferred:true }, { first });
        if (first && first !== account.accountId) capture({ agent:provider, email:first }, account.accountId);
      }
      return { ok:true };
    }, action === "delete")).finally(() => { if (action === "reset-quota") this.resetFlights.delete(resetKey); });
  }
  private mcpControl<T>(serviceId: string, action: string, method: string, output: z.ZodType<T>, body?: unknown) {
    const id = GatewayMcpServiceId.parse(serviceId);
    // Management stays pinned to the MCP owner; never replay writes on fallback.
    return this.control(this.mcpUrl, "/api/mcp/services/" + id + action, method, output, body, action === "/probe" ? 110000 : 30000);
  }
  startMcpOAuth(serviceId: string, body?: P.GatewayMcpOAuthStartRequest) {
    const payload = body ? P.GatewayMcpOAuthStartRequest.parse(body) : undefined;
    return this.mcpControl(
      serviceId,
      "/oauth/start",
      "POST",
      GatewayMcpOAuthStartResponse,
      payload && Object.keys(payload).length > 0 ? payload : undefined,
    );
  }
  completeMcpOAuth(body: P.GatewayMcpOAuthCompleteRequest) {
    return this.control(
      this.mcpUrl,
      "/api/mcp/oauth/complete",
      "POST",
      P.GatewayMcpOAuthCompleteResponse,
      P.GatewayMcpOAuthCompleteRequest.parse(body),
    );
  }
  getMcpOAuthStatus(serviceId: string) {
    return this.mcpControl(serviceId, "/oauth/status", "GET", GatewayMcpOAuthStatusResponse);
  }
  logoutMcpService(serviceId: string) {
    return this.mcpControl(serviceId, "/logout", "POST", GatewayMcpOAuthStatusResponse);
  }
  importMcpAuth(req: P.GatewayMcpImportRequest) {
    return this.control(this.mcpUrl, "/api/mcp/import", "POST", P.GatewayMcpImportResponse, P.GatewayMcpImportRequest.parse(req));
  }
  probeAllMcpServices(req: P.GatewayMcpProbeAllRequest) {
    return this.control(this.mcpUrl, "/api/mcp/probe-all", "POST", P.GatewayMcpProbeAllResponse, P.GatewayMcpProbeAllRequest.parse(req), 600000);
  }
  probeMcpService(serviceId: string) {
    return this.mcpControl(serviceId, "/probe", "POST", GatewayMcpConnection);
  }
  reconnectMcpService(serviceId: string) {
    return this.mcpControl(serviceId, "/reconnect", "POST", GatewayMcpConnection);
  }
  updateMcpService(serviceId: string, patch: GatewayMcpUpdateRequest) {
    return this.mcpControl(serviceId, "", "PATCH", GatewayMcpConnection, GatewayMcpUpdateRequest.parse(patch));
  }
  alignGatewayMcpRemote(serviceId: string) {
    return this.mcpControl(serviceId, "/align-remote", "POST", GatewayMcpConnection);
  }
  async reloadMcpState() {
    const storageId = (this.dataDir ? readGatewayStorageId(this.dataDir) : undefined) ?? (await this.resolveVerifiedStorageId());
    return this.json("/api/mcp/reload", {}, this.mcpUrl, AbortSignal.timeout(10000), "POST", storageId);
  }
  getMcpHubUrl() {
    return this.mcpUrl + "/mcp/hub";
  }
  getPluginStatuses() {
    return this.control(this.gatewayUrl, "/api/plugins/status", "GET", GatewayPluginsStatusResponse);
  }
  collectPluginUsage(sources?: string[], accountId?: string, storageId?: string) {
    return this.control(this.gatewayUrl, "/api/plugins/usage/collect", "POST", GatewayPluginUsageCollectResponse, P.GatewayPluginCollectRequest.parse({ sources, accountId }), 60000, storageId);
  }
  async routingPayload(path = "/api/routing", body?: unknown, storageId?: string) {
    const data = await this.json(path, body, this.gatewayUrl, undefined, undefined, storageId);
    return annotateRouting(
      GatewayRoutingResponse.parse({
        ...data,
        canArrangeAccounts: data?.canArrangeAccounts ?? false,
        mcpConnections: data?.mcpConnections ?? [],
      }),
    );
  }
  private async withRegistry(r: GatewayRoutingResponse) {
    if (!this.includeRegistry) return r;
    try {
      return { ...r, mcpConnections: await this.listMcpConnections() };
    } catch (error) {
      console.warn("[OwnGateway] 读取 MCP 连接列表失败，路由响应已降级:", error);
      return r;
    }
  }
  async getRouting() {
    return this.withRegistry(await this.routingPayload());
  }
  async setRoutingStrategy(req: SetRoutingStrategyRequest, storageId?: string) {
    return this.withRegistry(
      await this.routingPayload(
        "/api/routing/strategy",
        SetRoutingStrategyRequest.parse(req), storageId,
      ),
    );
  }
  async setAccountOrder(req: SetAccountOrderRequest, storageId?: string) {
    return this.withRegistry(
      await this.routingPayload(
        "/api/routing/order",
        SetAccountOrderRequest.parse(req),
        storageId,
      ),
    );
  }
  async updateModels(req: UpdateModelsRequest) {
    if (
      req.sources.some(
        (s) => !(LENNY_SOURCES as readonly string[]).includes(s.source),
      )
    )
      fail("订阅来源无效");
    return this.withRegistry(
      await this.routingPayload("/api/models", UpdateModelsRequest.parse(req)),
    );
  }
  async reportLennyCooldown(req: P.ReportLennyCooldownRequest) {
    return this.control(this.gatewayUrl, "/api/routing/lenny/cooldown", "POST", P.GatewayChangeResponse, P.ReportLennyCooldownRequestSchema.parse(req));
  }
  async clearLennyCooldown(req: P.ClearLennyCooldownRequest) {
    return this.control(this.gatewayUrl, "/api/routing/lenny/uncooldown", "POST", P.GatewayChangeResponse, P.ClearLennyCooldownRequestSchema.parse(req));
  }
  async dispose() { /* The hybrid backend owns the legacy adapter lifecycle. */ }
}
