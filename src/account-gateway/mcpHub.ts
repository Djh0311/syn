import { importMcpAuth } from "./mcpImport";
import {
  getUnifiedConfigCacheStamp,
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
} from "../infra/config/unifiedConfigStore";
import { recordExplicitMcpServiceDeletion } from "../infra/gateway/mcpRemoteSyncStore";
import { loadGatewayRuntimeSettingsWithStatus } from "../infra/gateway/runtimeSettings";
import {
  DEFAULT_PERMISSIONS_POLICY,
  parseSynHubIdentityHeaders,
  resolveEffectiveAllowWrite,
  type SynHubCallerIdentity,
} from "../shared/contracts/synHubAuthz";
import {
  resolveSynHubCodeModeLimits,
  type SynHubCodeModeSettings,
  type SynHubServiceUsageStats,
} from "../shared/contracts/synHubCodeMode";
import type { PermissionsDomain } from "../shared/contracts/unifiedConfig";
import type { GatewayMcpImportRequest, GatewayMcpProbeAllRequest, GatewayMcpProbeAllResponse } from "../shared/protocol";
import { GatewayMcpUpdateRequest, GatewayMcpOAuthStartResponse, type GatewayMcpConnection } from "../shared/protocol";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { CodeModeWorkerClient } from "./codemodeWorkerClient";
import {
  McpVault,
  type McpSealedSecrets,
  type McpVaultEntry,
} from "./mcpVault";
import {
  McpOAuthManager,
  type McpAuthorization,
  type McpOAuthCallbackParams,
  type McpOAuthCallbackResult,
} from "./mcpOAuth";
import { HttpMcpGuard } from "./mcpHttpGuard";
import { StdioMcpGuard, type McpLog, type StdioMcpOptions } from "./mcpStdioGuard";
import {
  clearHubConflict,
  entryConfigSignature,
  readHubConflicts,
  resolveAlignRemoteTarget,
  resolveMcpDataDir,
  syncHubLocalCatalog,
  vaultEntryHash,
} from "./mcpRemoteSync";
import {
  HubHttpGuard,
  addCustomService,
  applyEntryFields,
  buildEntryGuard,
  checkedServiceUrl,
  decodeURIComponentSafe,
  hydrateCatalogEntries,
  persistOverrides,
  publicEntryUrl,
  serviceConfig,
  stdioArgv,
  type CatalogState,
  type Entry,
  type McpHubConnection,
  type McpHubOptions,
  type McpServiceConfig,
  type OverrideFields,
} from "./mcpHubCatalog";
import {
  cachedToolsSnapshotFromList,
  executeMcpHubRpc,
  executeMcpRpc,
  probeAllMcpServices,
  probeMcpService,
  servicePrefixForName,
  type McpHubRpcHost,
} from "./mcpHubRpc";
import { SynHubLocalBridge } from "./synHubLocalBridge";
import { SynHubUsageStore } from "./synHubUsageStore";

export { StdioMcpGuard, type McpLog, type StdioMcpOptions };
export type { McpHubConnection, McpHubOptions, McpServiceConfig };

export class McpHub {
  private entries = new Map<string, Entry>();
  private vault: McpVault;
  private oauth: McpOAuthManager;
  private overridesEnabled: Record<string, boolean> = Object.create(null);
  private overridesAllowWrite: Record<string, boolean> = Object.create(null);
  private overridesFields: Record<string, OverrideFields> = Object.create(null);
  private oauthStarting = new Set<string>();
  private oauthExchanging = new Set<string>();
  private oauthAttempts = new Map<string, { state: string; expiresAt: number; failed?: boolean }>();
  private listRevision = 0;
  private customConfigs: McpServiceConfig[] = [];
  private listCache?: { at: number; key: string; tools: Row[] };
  private listing = new Map<string, Promise<Row[]>>();
  private closed = false;
  private probing = false;
  private temporaryGuards = new Map<Entry, NonNullable<Entry["guard"]>>();
  private vaultHashes = new Map<string, string>();
  private reconnecting = new Map<string, Promise<boolean>>();
  private readonly usageStore: SynHubUsageStore;
  private readonly localBridge: SynHubLocalBridge;
  private readonly codeModeClient: CodeModeWorkerClient;
  private codeModeLimitsOverride?: Partial<SynHubCodeModeSettings>;
  private readonly rpcHost: McpHubRpcHost;
  private turnIdentities = new Map<string, { identity: SynHubCallerIdentity; updatedAt: number }>();
  private baseNonSensitive = new Map<string, { enabled: boolean; url?: string; description?: string; transport: Entry["kind"] }>();
  private unifiedAppliedIds = new Set<string>();
  private unifiedMcpStamp = "";
  private static readonly IDLE_RECONNECT_MS = 10 * 60_000;
  private static readonly TURN_IDENTITY_TTL_MS = 6 * 60 * 60 * 1000;

  constructor(
    private lenny: string,
    private initMs?: number,
    private requestMs?: number,
    private listBudgetMs = 12000,
    private onLog?: McpLog,
    private opts?: McpHubOptions,
  ) {
    this.vault = new McpVault(opts?.stateDir);
    this.oauth = new McpOAuthManager(this.vault, opts?.fetch);
    const resolvedDataDir = resolveMcpDataDir(opts);
    this.usageStore = new SynHubUsageStore(opts?.stateDir);
    this.localBridge = new SynHubLocalBridge({
      kernelBaseUrl: opts?.kernelBaseUrl,
      kernelAuthToken: opts?.kernelAuthToken,
      dataDir: opts?.dataDir ?? (opts?.stateDir ? resolvedDataDir : undefined),
      fetch: opts?.fetch,
    });
    this.codeModeClient = new CodeModeWorkerClient({
      workerPath: opts?.codeModeWorkerPath,
      execPath: opts?.codeModeExecPath,
      electronRunAsNode: opts?.codeModeElectronRunAsNode,
      idleRecycleMs: opts?.codeModeIdleRecycleMs,
      onLog,
    });
    this.rpcHost = {
      entries: this.entries,
      vault: this.vault,
      listBudgetMs: this.listBudgetMs,
      temporaryGuards: this.temporaryGuards,
      listing: this.listing,
      usageStore: this.usageStore,
      localBridge: this.localBridge,
      codeModeClient: this.codeModeClient,
      isClosed: () => this.closed,
      isProbing: () => this.probing,
      setProbing: (v) => { this.probing = v; },
      getListRevision: () => this.listRevision,
      getListCache: () => this.listCache,
      setListCache: (c) => { this.listCache = c; },
      invalidate: () => this.invalidate(),
      buildGuard: (e) => this.buildGuard(e),
      needsAuth: (e) => this.needsAuth(e),
      connections: () => this.connections(),
      getCodeModeLimits: () => this.getCodeModeLimits(),
      getPermissionsPolicy: () => this.getPermissionsPolicy(),
      getServiceAllowWriteOverride: (serviceId) =>
        Object.hasOwn(this.overridesAllowWrite, serviceId)
          ? this.overridesAllowWrite[serviceId]
          : undefined,
      hasActiveTurnIdentity: (threadId, expectedTurnId) =>
        this.hasActiveTurnIdentity(threadId, expectedTurnId),
      resolveLiveCaller: (caller) => this.resolveLiveCaller(caller),
      ensureServiceReadyForCall: async (serviceId) => {
        const target = this.entries.get(serviceId);
        if (target && this.shouldProbeIdleHttpEntry(target)) {
          await this.ensureHttpReadyForCall(target, false);
        }
      },
    };
    this.hydrateCatalogEntries();
    for (const e of this.entries.values()) {
      this.buildGuard(e);
      this.vaultHashes.set(e.info.id, vaultEntryHash(this.vault.get(e.info.id)));
    }
    syncHubLocalCatalog(this.dataDir(), this.entries.values(), this.vault);
  }

  private captureBaseNonSensitive() {
    this.baseNonSensitive.clear();
    for (const [id, e] of this.entries) {
      this.baseNonSensitive.set(id, {
        enabled: e.info.enabled,
        url: e.url,
        description: e.info.description,
        transport: e.kind,
      });
    }
  }

  private handleUrlChangedSecurityReset(e: Entry) {
    const id = e.info.id;
    e.guard?.close();
    // Never send previous OAuth tokens or custom headers to a different endpoint URL.
    this.clearOAuth(id);
    this.vault.update(id, { headers: undefined, headersBoundUrl: undefined });
    this.resetGuard(e);
    e.expectsOAuth = false;
  }

  /**
   * Projects shared non-sensitive MCP connection config (`entries-and-connections.mcpConnections`)
   * from committed unified config onto live entries so commits and rollbacks take effect consistently.
   * Credentials remain exclusively in `McpVault` (never stored in unified config).
   */
  private syncUnifiedMcpConnectionsIfChanged(force = false): void {
    const resolvedDataDir = this.opts?.dataDir || this.opts?.stateDir ? this.dataDir() : undefined;
    if (!resolvedDataDir) return;
    const stamp = getUnifiedConfigCacheStamp(resolvedDataDir);
    if (!force && stamp === this.unifiedMcpStamp) return;
    this.unifiedMcpStamp = stamp;
    if (!isUnifiedConfigInitialized(resolvedDataDir)) return;

    let mcpConnections: ReturnType<typeof readCommittedUnifiedConfig>["domains"]["entries-and-connections"]["mcpConnections"];
    try {
      mcpConnections = readCommittedUnifiedConfig(resolvedDataDir).domains["entries-and-connections"].mcpConnections;
    } catch (err) {
      console.warn("[McpHub] 读取统一配置 mcpConnections 失败，沿用现有连接状态:", err);
      return;
    }

    let changed = false;
    const nextApplied = new Set<string>();
    for (const [id, entry] of this.entries) {
      const shared = mcpConnections[id];
      const vaultEntry = this.vault.get(id);
      if (shared) {
        nextApplied.add(id);
        const nextUrl =
          shared.url && (entry.kind === "http" || entry.kind === "sse" || entry.kind === "bridge")
            ? (() => {
                try {
                  return checkedServiceUrl(shared.url);
                } catch (err) {
                  console.warn("[McpHub] 忽略统一配置中的非法 MCP URL:", id, err);
                  return entry.url;
                }
              })()
            : entry.url;
        const nextDesc = shared.description ?? "";
        const nextEnabled = shared.enabled;
        const urlChanged = nextUrl !== entry.url;
        const descChanged = nextDesc !== (entry.info.description ?? "");
        const enabledChanged = nextEnabled !== entry.info.enabled;
        const boundUrlMismatch = Boolean(vaultEntry?.headersBoundUrl && nextUrl && vaultEntry.headersBoundUrl !== nextUrl);
        if (boundUrlMismatch || (!force && urlChanged)) {
          this.handleUrlChangedSecurityReset(entry);
          changed = true;
        }
        if (urlChanged || descChanged || enabledChanged) {
          entry.info.enabled = nextEnabled;
          applyEntryFields(entry, {
            ...(urlChanged ? { url: nextUrl } : {}),
            ...(descChanged ? { description: nextDesc } : {}),
          });
          if (urlChanged || enabledChanged) {
            this.resetGuard(entry);
          }
          changed = true;
        }
      } else {
        const base = this.unifiedAppliedIds.has(id) ? this.baseNonSensitive.get(id) : undefined;
        const targetUrl = base ? base.url : entry.url;
        const boundUrlMismatch = Boolean(vaultEntry?.headersBoundUrl && targetUrl && vaultEntry.headersBoundUrl !== targetUrl);
        if (boundUrlMismatch) {
          this.handleUrlChangedSecurityReset(entry);
          changed = true;
        }
        if (base) {
          const urlChanged = base.url !== entry.url;
          const descChanged = (base.description ?? "") !== (entry.info.description ?? "");
          const enabledChanged = base.enabled !== entry.info.enabled;
          if (urlChanged || descChanged || enabledChanged) {
            if (!boundUrlMismatch && !force && urlChanged) {
              this.handleUrlChangedSecurityReset(entry);
            }
            entry.info.enabled = base.enabled;
            applyEntryFields(entry, {
              ...(urlChanged ? { url: base.url } : {}),
              ...(descChanged ? { description: base.description ?? "" } : {}),
            });
            if (urlChanged || enabledChanged) {
              this.resetGuard(entry);
            }
            changed = true;
          }
        }
      }
    }
    this.unifiedAppliedIds = nextApplied;
    if (changed) {
      this.invalidate();
    }
  }

  private dataDir() {
    return resolveMcpDataDir(this.opts);
  }
  private catalogState(): CatalogState {
    return {
      entries: this.entries,
      overridesEnabled: this.overridesEnabled,
      overridesAllowWrite: this.overridesAllowWrite,
      overridesFields: this.overridesFields,
      customConfigs: this.customConfigs,
    };
  }
  private hydrateCatalogEntries() {
    const state = this.catalogState();
    hydrateCatalogEntries(this.lenny, this.opts, state, () => this.captureBaseNonSensitive());
    this.unifiedAppliedIds.clear();
    this.unifiedMcpStamp = "";
    this.syncUnifiedMcpConnectionsIfChanged(true);
  }
  private persistOverrides() {
    persistOverrides(this.opts?.stateDir, this.catalogState());
  }
  private buildGuard(e: Entry) {
    buildEntryGuard(e, {
      vault: this.vault,
      oauth: this.oauth,
      temporaryGuards: this.temporaryGuards,
      initMs: this.initMs,
      requestMs: this.requestMs,
      onLog: this.onLog,
      fetchImpl: this.opts?.fetch,
    });
  }
  private invalidate() {
    this.listRevision++;
    this.listCache = undefined;
  }

  /** Pure in-memory read-only snapshot of cached MCP tools; never starts idle guards or child processes. */
  cachedToolsSnapshot(): Array<{ name: string; serverId?: string; description?: string }> {
    return [
      ...cachedToolsSnapshotFromList(this.entries, this.listCache?.tools ?? []),
      ...this.localBridge.cachedToolsSnapshot(),
    ];
  }

  getCodeModeLimits(): SynHubCodeModeSettings {
    if (this.codeModeLimitsOverride) {
      return resolveSynHubCodeModeLimits(this.codeModeLimitsOverride);
    }
    if (this.opts?.dataDir || this.opts?.stateDir) {
      const loaded = loadGatewayRuntimeSettingsWithStatus(this.dataDir());
      if (loaded.ok && loaded.settings.synHubCodeMode) {
        return resolveSynHubCodeModeLimits(loaded.settings.synHubCodeMode);
      }
    }
    return resolveSynHubCodeModeLimits();
  }

  setCodeModeLimitsOverride(limits?: Partial<SynHubCodeModeSettings>): void {
    this.codeModeLimitsOverride = limits;
  }

  setCodeModeWorkerPath(workerPath?: string): void {
    this.codeModeClient.setWorkerPath(workerPath);
  }

  getCodeModeWorkerPid(): number | null {
    return this.codeModeClient.getActivePid();
  }

  getServiceUsageStats(serviceId: string): SynHubServiceUsageStats {
    return this.usageStore.getOrEmpty(serviceId);
  }

  private pruneTurnIdentities(now = Date.now()): void {
    for (const [threadId, entry] of this.turnIdentities) {
      if (now - entry.updatedAt > McpHub.TURN_IDENTITY_TTL_MS) {
        this.turnIdentities.delete(threadId);
      }
    }
  }

  setTurnIdentity(threadId: string, identity: SynHubCallerIdentity): void {
    const cleanId = threadId.trim();
    if (!cleanId) return;
    const now = Date.now();
    this.pruneTurnIdentities(now);
    this.turnIdentities.set(cleanId, {
      identity: { ...identity, threadId: identity.threadId ?? cleanId },
      updatedAt: now,
    });
  }

  clearTurnIdentity(threadId: string, turnId?: string): boolean {
    const cleanId = threadId.trim();
    if (!cleanId) return false;
    const existing = this.turnIdentities.get(cleanId);
    if (!existing) return false;
    const cleanTurnId = turnId?.trim();
    if (cleanTurnId && existing.identity.turnId !== cleanTurnId) return false;
    return this.turnIdentities.delete(cleanId);
  }

  hasActiveTurnIdentity(threadId: string, expectedTurnId?: string): boolean {
    const cleanId = threadId.trim();
    if (!cleanId) return false;
    this.pruneTurnIdentities();
    const live = this.turnIdentities.get(cleanId);
    if (!live) return false;
    const cleanTurnId = expectedTurnId?.trim();
    if (cleanTurnId) return live.identity.turnId === cleanTurnId;
    return true;
  }

  resolveLiveCaller(caller: SynHubCallerIdentity): SynHubCallerIdentity {
    const cleanId = caller.threadId?.trim();
    if (!cleanId) return caller;
    this.pruneTurnIdentities();
    const live = this.turnIdentities.get(cleanId);
    if (!live) return caller;
    return {
      ...caller,
      ...live.identity,
      projectId: live.identity.projectId ?? caller.projectId,
      machineId: live.identity.machineId ?? caller.machineId,
      threadId: live.identity.threadId ?? cleanId,
    };
  }

  resolveCallerIdentity(
    headers?: Record<string, string | string[] | undefined>,
  ): SynHubCallerIdentity {
    const parsed = parseSynHubIdentityHeaders(headers ?? {});
    return this.resolveLiveCaller({
      ...parsed,
      role: parsed.role ?? "main",
    });
  }

  getPermissionsPolicy(): PermissionsDomain {
    const resolvedDataDir = this.opts?.dataDir || this.opts?.stateDir ? this.dataDir() : undefined;
    if (!resolvedDataDir) {
      return DEFAULT_PERMISSIONS_POLICY;
    }
    return readCommittedUnifiedConfig(resolvedDataDir).domains.permissions;
  }

  private needsAuth(e: Entry) {
    return e.guard instanceof HttpMcpGuard && e.guard.needsAuth;
  }

  connections(): McpHubConnection[] {
    this.syncUnifiedMcpConnectionsIfChanged();
    const conflicts = readHubConflicts(this.dataDir());
    const permissions = this.getPermissionsPolicy();
    return [...this.entries.values()].map((e) => {
      const auth = this.vault.hasAuth(e.info.id);
      const vaultEntry = this.vault.get(e.info.id);
      const refreshErr = this.oauth.getLastRefreshError(e.info.id);
      const hasCredentials = Object.values((e.kind === "stdio" ? vaultEntry?.env : vaultEntry?.headers) ?? {}).some(Boolean);
      const refreshInvalidGrant = refreshErr?.code === "invalid_grant";
      const eligible = (!refreshInvalidGrant && !!(vaultEntry?.refreshToken && vaultEntry.tokenEndpoint)) ||
        !!(vaultEntry?.accessToken && (vaultEntry.expiresAt === undefined || vaultEntry.expiresAt > Date.now() + 30_000));
      const lacksOAuth = !eligible && !hasCredentials &&
        !!(e.expectsOAuth || vaultEntry?.clientId || vaultEntry?.tokenEndpoint || vaultEntry?.everAuthenticated === true || auth.authenticated);
      const needsAuth = this.needsAuth(e) || refreshInvalidGrant || (!e.guard?.running && (this.oauthAttempts.get(e.info.id)?.failed || lacksOAuth));
      const effectiveLastError = e.lastError ?? (refreshErr ? `${refreshErr.code}: ${refreshErr.message}` : undefined);
      const status = !e.info.enabled ? "disabled" : needsAuth ? "needs_auth" : e.lastError ? "error" :
        e.guard?.running ? "connected" : eligible || hasCredentials ? "authorized_idle" : e.info.status;
      const transportConflict = conflicts[e.info.id];
      const runtimeAuthChallenge =
        this.needsAuth(e) ||
        e.lastError === "authorization required" ||
        e.lastError === "需要授权";
      const hadAuthHistory = Boolean(
        auth.authenticated ||
        vaultEntry?.accessToken ||
        vaultEntry?.refreshToken ||
        this.vault.hasAuthHistory(e.info.id) ||
        refreshInvalidGrant,
      );
      const authExpired = Boolean(
        e.info.enabled &&
        hadAuthHistory &&
        !eligible &&
        !hasCredentials &&
        (refreshInvalidGrant || runtimeAuthChallenge || !e.guard?.running),
      );
      const usageStats = this.usageStore.get(e.info.id);
      return {
        ...e.info,
        name: this.vault.redact(e.info.name),
        description: e.info.description === undefined ? undefined : this.vault.redact(e.info.description),
        status,
        detail: status === "disabled" ? "已停用" : status === "needs_auth" ? "需要授权" :
          status === "error" ? effectiveLastError : status === "connected" ? "已连接" :
          status === "authorized_idle" ? (refreshErr ? `已授权 · 上次刷新异常 (${refreshErr.code})` : "已授权 · 用时自动连接") :
          e.lastCheckedAt || e.previouslyConnected ? "当前空闲" : e.info.detail,
        authType:
          (needsAuth && !auth.headerKeys.length) ||
          vaultEntry?.accessToken ||
          vaultEntry?.refreshToken ||
          vaultEntry?.tokenEndpoint ||
          vaultEntry?.clientId || e.expectsOAuth
            ? ("oauth" as const)
            : auth.headerKeys.length
              ? ("headers" as const)
              : ("none" as const),
        authenticated: auth.authenticated,
        custom: e.source === "custom",
        hasHeaders: auth.headerKeys.length > 0,
        hasEnv: auth.envKeys.length > 0,
        allowWrite: resolveEffectiveAllowWrite({
          sharedAllowWrite: Object.hasOwn(permissions.allowWrite, e.info.id)
            ? permissions.allowWrite[e.info.id]
            : undefined,
          legacyCodeModeAllowWrite: Object.hasOwn(this.overridesAllowWrite, e.info.id)
            ? this.overridesAllowWrite[e.info.id]
            : e.info.allowWrite,
        }).displayAllowWrite,
        hadAuthHistory,
        authExpired,
        ...(usageStats ? { usageStats } : {}),
        url: publicEntryUrl(e, this.vault),
        lastError: effectiveLastError,
        lastCheckedAt: e.lastCheckedAt,
        ...(transportConflict ? { transportConflict } : {}),
      };
    });
  }

  close() {
    this.closed = true;
    this.turnIdentities.clear();
    this.codeModeClient.close();
    this.usageStore.close();
    for (const guard of this.temporaryGuards.values()) guard.close();
    this.oauthAttempts.clear();
    for (const e of this.entries.values()) e.guard?.close();
    this.oauth.close();
  }

  reauth(id: string): Row;
  reauth(id: string, callbackUrl: string): Promise<McpAuthorization>;
  reauth(id: string, callbackUrl?: string): Row | Promise<McpAuthorization> {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    if (callbackUrl !== undefined) return this.startOAuth(id, callbackUrl);
    return {
      serviceId: id,
      action: "reauth_on_host",
      instructions:
        "在运行此服务的机器上打开该服务的官方登录入口，按提供方提示完成授权。",
    };
  }

  async startOAuth(id: string, callbackUrl: string): Promise<McpAuthorization> {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    if (!e.info.enabled) fail("Service is disabled", 409);
    if (!e.url || (e.kind !== "http" && e.kind !== "sse"))
      fail("Service does not support OAuth", 400);
    this.checkOAuthStarting(id);
    if (this.oauthExchanging.has(id)) fail("OAuth 回调处理中，请稍后重试", 409);
    const url = checkedServiceUrl(e.url);
    if (this.vault.redact(decodeURIComponentSafe(url)) !== decodeURIComponentSafe(url)) fail("Invalid service URL");
    this.oauthAttempts.delete(id);
    this.oauth.dropPending(id);
    this.oauthStarting.add(id);
    e.expectsOAuth = true;
    try {
      const auth = await this.oauth.startAuthorization(id, url, callbackUrl);
      if (this.closed || this.vault.redact(decodeURIComponentSafe(auth.authUrl)) !== decodeURIComponentSafe(auth.authUrl))
        fail("MCP authorization failed");
      GatewayMcpOAuthStartResponse.parse(auth);
      this.oauthAttempts.set(id, { state: auth.state, expiresAt: auth.expiresAt });
      return auth;
    } catch (error) {
      this.oauthAttempts.set(id, { state: "", expiresAt: 0, failed: true });
      throw error;
    } finally {
      this.oauthStarting.delete(id);
    }
  }

  private checkOAuthStarting(id: string) {
    if (this.oauthStarting.has(id)) fail("OAuth 准备中，请稍后重试", 409);
  }

  async handleOAuthCallback(
    params: McpOAuthCallbackParams,
  ): Promise<McpOAuthCallbackResult> {
    const state = params instanceof URLSearchParams ? params.get("state") : params.state;
    const active = [...this.oauthAttempts].find(([, attempt]) => attempt.state === state);
    if (!active || active[1].failed || active[1].expiresAt <= Date.now())
      return { ok: false, serviceId: "", error: "MCP authorization failed" };
    const [id, attempt] = active;
    if (this.oauthExchanging.has(id)) return { ok: false, serviceId: "", error: "MCP authorization failed" };
    this.oauthExchanging.add(id);
    const result = await this.oauth.handleCallback(params).finally(() => this.oauthExchanging.delete(id));
    // An exchange consumed by the manager is single-use. Ignore duplicate
    // callbacks racing it; only an outcome attributed to this service settles it.
    if (this.oauthAttempts.get(id) === attempt && result.serviceId === id) {
      if (result.ok) {
        this.oauthAttempts.delete(id);
        const e = this.entries.get(id);
        if (e) this.resetGuard(e);
        this.invalidate();
      } else attempt.failed = true;
    }
    return result;
  }

  oauthStatus(id: string) {
    if (!this.entries.has(id)) fail("Unknown service", 404);
    const attempt = this.oauthAttempts.get(id);
    const refreshError = this.oauth.getLastRefreshError(id);
    return {
      id,
      ...this.vault.hasAuth(id),
      ...(attempt && attempt.expiresAt > Date.now() && !attempt.failed ? { pending: true } : {}),
      ...(attempt?.failed ? { authorizationFailed: true } : {}),
      ...(refreshError ? { refreshError } : {}),
    };
  }

  logout(id: string) {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    e.expectsOAuth ||= this.vault.hasAuth(id).authenticated || this.needsAuth(e);
    this.clearOAuth(id);
    this.resetGuard(e);
    this.invalidate();
  }

  importMagpieSignins(req: GatewayMcpImportRequest) {
    if (!this.opts?.configHome) fail("未配置 MCP 授权导入目录");
    const targets = [...this.entries.values()].flatMap(e => e.url && (e.kind === "http" || e.kind === "sse")
      ? [{ id: e.info.id, url: e.url }] : []);
    const result = importMcpAuth(this.opts.configHome, targets, this.vault, req, ids => {
      for (const id of ids) {
        this.checkOAuthStarting(id);
        if (this.oauthExchanging.has(id)) fail("OAuth 回调处理中，请稍后重试", 409);
      }
    });
    for (const item of result.items) {
      if (item.status !== "imported" || !item.serviceId) continue;
      this.oauth.invalidateAuthorization(item.serviceId);
      this.oauthAttempts.delete(item.serviceId);
      this.resetGuard(this.entries.get(item.serviceId)!);
    }
    if (result.importedCount) this.invalidate();
    return result;
  }

  probeAllServices(req: GatewayMcpProbeAllRequest = {}): Promise<GatewayMcpProbeAllResponse> {
    return probeAllMcpServices(this.rpcHost, req);
  }

  probeService(id: string): Promise<McpHubConnection> {
    return probeMcpService(this.rpcHost, id);
  }

  reconnectService(id: string): McpHubConnection {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    this.resetGuard(e);
    this.invalidate();
    return this.connections().find((c) => c.id === id)!;
  }

  private resetGuard(e: Entry) {
    e.previouslyConnected ||= e.guard?.running || !!(e.lastCheckedAt && !e.lastError);
    e.expectsOAuth ||= this.needsAuth(e);
    this.buildGuard(e);
    e.info.status = "stopped";
    e.info.toolCount = null;
    e.info.detail = !e.info.enabled ? "已停用" : e.legacyNoTarget ? "使用原桥接，本机尚未代理" : "尚未连接";
    e.lastError = undefined;
    e.lastCheckedAt = undefined;
  }

  private clearOAuth(id: string) {
    this.checkOAuthStarting(id);
    this.oauthAttempts.delete(id);
    this.oauth.logout(id);
  }

  updateService(id: string, patch: GatewayMcpUpdateRequest): McpHubConnection {
    this.syncUnifiedMcpConnectionsIfChanged();
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    const { url: rawUrl, description, enabled, allowWrite, headers, env } = GatewayMcpUpdateRequest.parse(patch);
    const url = rawUrl === undefined ? undefined : checkedServiceUrl(rawUrl);
    if (url !== undefined && e.kind !== "http" && e.kind !== "sse" && e.kind !== "bridge")
      fail("Only HTTP/SSE services can update their URL", 409);

    const moved = url !== undefined && url !== e.url;
    if (moved || enabled === false) this.checkOAuthStarting(id);
    if (!moved && enabled === false && this.oauthAttempts.has(id)) {
      // Keep current tokens on disable; reject outstanding browser callbacks.
      if (this.oauthExchanging.has(id)) fail("OAuth 回调处理中，请稍后重试", 409);
      this.oauthAttempts.delete(id);
    }
    const fields = { ...(url !== undefined && { url }), ...(description !== undefined && { description }) };
    const resolvedDataDir = this.opts?.dataDir || this.opts?.stateDir ? this.dataDir() : undefined;
    const unifiedOwnsNonSensitive = Boolean(resolvedDataDir && isUnifiedConfigInitialized(resolvedDataDir));
    const shouldPersistNonSensitive = !unifiedOwnsNonSensitive;
    if (
      (shouldPersistNonSensitive && (url !== undefined || description !== undefined || enabled !== undefined)) ||
      allowWrite !== undefined
    ) {
      const previousFields = this.overridesFields,
        previousEnabled = this.overridesEnabled,
        previousAllowWrite = this.overridesAllowWrite,
        previousConfigs = this.customConfigs;
      if (e.source === "custom") {
        this.customConfigs = this.customConfigs.map((c) =>
          c.id === id
            ? {
                ...c,
                ...(shouldPersistNonSensitive ? fields : {}),
                ...(allowWrite !== undefined ? { allowWrite } : {}),
              }
            : c,
        );
      } else if (shouldPersistNonSensitive && Object.keys(fields).length) {
        this.overridesFields = { ...this.overridesFields, [id]: { ...this.overridesFields[id], ...fields } };
      }
      if (shouldPersistNonSensitive && enabled !== undefined) this.overridesEnabled = { ...this.overridesEnabled, [id]: enabled };
      if (allowWrite !== undefined) this.overridesAllowWrite = { ...this.overridesAllowWrite, [id]: allowWrite };
      try { this.persistOverrides(); } catch (error) {
        this.overridesFields = previousFields;
        this.overridesEnabled = previousEnabled;
        this.overridesAllowWrite = previousAllowWrite;
        this.customConfigs = previousConfigs;
        this.invalidate();
        throw error;
      }
    }
    if (moved) {
      this.handleUrlChangedSecurityReset(e);
    }
    const toggled = enabled !== undefined && e.info.enabled !== enabled;
    if (enabled !== undefined) e.info.enabled = enabled;
    if (allowWrite !== undefined) e.info.allowWrite = allowWrite;
    applyEntryFields(e, fields);
    if (moved || toggled || headers !== undefined || env !== undefined) this.resetGuard(e);
    this.invalidate();
    if (headers !== undefined || env !== undefined) this.writeServiceSecrets(id, { headers, env });
    this.vaultHashes.set(id, vaultEntryHash(this.vault.get(id)));
    syncHubLocalCatalog(this.dataDir(), this.entries.values(), this.vault);
    return this.connections().find(c => c.id === id)!;
  }

  removeService(id: string) {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    if (e.source !== "custom") fail("不能删除磁盘发现的服务原件，只能停用", 409);
    this.clearOAuth(id);
    this.vault.update(id, { headers: undefined, env: undefined });
    const previous = this.customConfigs,
      enabled = this.overridesEnabled[id],
      allowWrite = this.overridesAllowWrite[id],
      fields = this.overridesFields[id];
    this.customConfigs = previous.filter(c => c.id !== id);
    delete this.overridesEnabled[id];
    delete this.overridesAllowWrite[id];
    delete this.overridesFields[id];
    try { this.persistOverrides(); } catch (error) {
      this.customConfigs = previous;
      if (enabled !== undefined) this.overridesEnabled[id] = enabled;
      if (allowWrite !== undefined) this.overridesAllowWrite[id] = allowWrite;
      if (fields !== undefined) this.overridesFields[id] = fields;
      this.resetGuard(e);
      this.invalidate();
      throw error;
    }
    e.guard?.close();
    this.temporaryGuards.get(e)?.close();
    e.guard = undefined;
    this.entries.delete(id);
    this.vaultHashes.delete(id);
    const resolvedDataDir = this.dataDir();
    if (resolvedDataDir) {
      recordExplicitMcpServiceDeletion(resolvedDataDir, id);
    }
    syncHubLocalCatalog(resolvedDataDir, this.entries.values(), this.vault);
    this.invalidate();
    return { ok: true };
  }

  restoreSyncServices(before: { id: string; enabled: boolean }[]) {
    const known = new Map(before.map(item => [item.id, item.enabled]));
    const current = this.connections();
    const added = current.filter(c => !known.has(c.id));
    if (added.some(c => this.entries.get(c.id)?.source !== "custom" || c.hasHeaders || c.hasEnv || c.authenticated || this.oauthAttempts.has(c.id)))
      fail("Synced MCP service has local configuration; cannot undo", 409);
    for (const c of added) this.removeService(c.id);
    for (const c of current) {
      const enabled = known.get(c.id);
      if (enabled !== undefined && enabled !== c.enabled) this.setServiceEnabled(c.id, enabled);
    }
  }

  setServiceEnabled(id: string, enabled: boolean) {
    return this.updateService(id, { enabled });
  }

  setServiceSecrets(id: string, secrets: McpSealedSecrets) {
    this.updateService(id, secrets);
    return this.oauthStatus(id);
  }

  private writeServiceSecrets(id: string, secrets: McpSealedSecrets) {
    const patch: Partial<McpVaultEntry> = {};
    if (secrets.headers !== undefined) {
      const hasHeaders = Object.keys(secrets.headers).length > 0;
      patch.headers = hasHeaders ? secrets.headers : undefined;
      patch.headersBoundUrl = hasHeaders ? this.entries.get(id)?.url : undefined;
    }
    if (secrets.env !== undefined)
      patch.env = Object.keys(secrets.env).length ? secrets.env : undefined;
    this.vault.update(id, patch);
  }

  upsertService(config: McpServiceConfig): McpHubConnection {
    const s = serviceConfig.parse(config);
    if (s.id.includes("__")) fail("Service ID must not contain __", 400);
    if (s.transport === "stdio" && !stdioArgv(s)?.[0])
      fail("Invalid service", 400);
    if (s.transport !== "stdio" || s.url !== undefined) s.url = checkedServiceUrl(s.url ?? "");
    if (this.entries.has(s.id)) fail("Service already exists", 409);
    addCustomService(this.entries, s);
    this.customConfigs = this.customConfigs
      .filter((c) => c.id !== s.id)
      .concat([s]);
    this.persistOverrides();
    const e = this.entries.get(s.id)!;
    this.baseNonSensitive.set(s.id, {
      enabled: e.info.enabled,
      url: e.url,
      description: e.info.description,
      transport: e.kind,
    });
    this.buildGuard(e);
    this.vaultHashes.set(s.id, vaultEntryHash(this.vault.get(s.id)));
    syncHubLocalCatalog(this.dataDir(), this.entries.values(), this.vault);
    this.invalidate();
    return this.connections().find((c) => c.id === s.id)!;
  }

  applyVaultSyncBundle(rawBundle: unknown) {
    const result = this.vault.applySyncBundle(rawBundle);
    if (
      result.applied > 0 ||
      (result.cleared ?? 0) > 0 ||
      (result.appliedMcpServices ?? 0) > 0 ||
      (result.mcpConflicts ?? 0) > 0
    ) {
      this.reloadFromDisk();
    }
    return result;
  }

  reloadFromDisk(): { ok: true; added: number; updated: number; removed: number; vaultReloaded: boolean; conflicts: number } {
    const oldEntries = new Map(this.entries);
    this.entries.clear();
    this.overridesEnabled = Object.create(null);
    this.overridesAllowWrite = Object.create(null);
    this.overridesFields = Object.create(null);
    this.customConfigs = [];
    this.localBridge.invalidate();
    this.hydrateCatalogEntries();
    let added = 0, updated = 0, removed = 0, vaultReloaded = false;
    for (const [id, old] of oldEntries) {
      if (!this.entries.has(id)) {
        this.temporaryGuards.get(old)?.close();
        old.guard?.close();
        this.vaultHashes.delete(id);
        removed++;
      }
    }
    for (const [id, fresh] of [...this.entries.entries()]) {
      const old = oldEntries.get(id);
      const nextHash = vaultEntryHash(this.vault.get(id));
      const prevHash = this.vaultHashes.get(id) ?? "";
      if (!old) {
        this.buildGuard(fresh);
        this.vaultHashes.set(id, nextHash);
        added++;
        continue;
      }
      const sigChanged = entryConfigSignature(old) !== entryConfigSignature(fresh);
      const secretChanged = nextHash !== prevHash;
      if (!sigChanged) {
        old.info.name = fresh.info.name;
        old.info.description = fresh.info.description;
        old.info.allowWrite = fresh.info.allowWrite;
        old.source = fresh.source;
        this.entries.set(id, old);
        if (secretChanged) {
          this.vaultHashes.set(id, nextHash);
          vaultReloaded = true;
          updated++;
          this.oauth.invalidateAuthorization(id);
          const idle = !old.guard?.running && (!(old.guard instanceof HubHttpGuard) || old.guard.inFlight === 0);
          if (idle) this.resetGuard(old);
        }
      } else {
        this.temporaryGuards.get(old)?.close();
        old.guard?.close();
        this.buildGuard(fresh);
        this.vaultHashes.set(id, nextHash);
        updated++;
      }
    }
    const dataDir = this.dataDir();
    syncHubLocalCatalog(dataDir, this.entries.values(), this.vault);
    this.invalidate();
    return { ok: true, added, updated, removed, vaultReloaded, conflicts: Object.keys(readHubConflicts(dataDir)).length };
  }

  async alignRemoteService(id: string): Promise<McpHubConnection> {
    const e = this.entries.get(id);
    if (!e) fail("Unknown service", 404);
    const dataDir = this.dataDir();
    const { remoteTransport, url, remoteEnabled } = resolveAlignRemoteTarget(dataDir, id);
    if (e.guard instanceof StdioMcpGuard) await e.guard.closeAndWait();
    else e.guard?.close();
    this.temporaryGuards.get(e)?.close();
    if (e.source === "custom") {
      this.customConfigs = this.customConfigs.map((c) =>
        c.id === id ? { id: c.id, name: c.name, description: c.description, transport: remoteTransport, url, enabled: remoteEnabled } : c,
      );
    } else {
      this.overridesFields = { ...this.overridesFields, [id]: { ...this.overridesFields[id], transport: remoteTransport, url } };
      this.overridesEnabled = { ...this.overridesEnabled, [id]: remoteEnabled };
    }
    this.persistOverrides();
    e.kind = remoteTransport;
    e.url = url;
    e.command = undefined;
    e.inlineSource = undefined;
    e.legacyNoTarget = false;
    e.info.transport = remoteTransport;
    e.info.enabled = remoteEnabled;
    this.resetGuard(e);
    clearHubConflict(dataDir, id);
    syncHubLocalCatalog(dataDir, this.entries.values(), this.vault);
    this.invalidate();
    return this.connections().find((c) => c.id === id)!;
  }

  private resolveCallToolEntry(body: Row, isHub: boolean): Entry | undefined {
    if (body.method !== "tools/call") return undefined;
    const params = isRow(body.params) ? body.params : undefined;
    const serviceId = typeof body.serviceId === "string" && body.serviceId ? body.serviceId : undefined;
    if (serviceId) return this.entries.get(serviceId);
    const rawName =
      isHub && params?.name === "call_tool" && isRow(params.arguments)
        ? params.arguments.name
        : params?.name;
    if (typeof rawName !== "string" || !rawName) return undefined;
    const prefix = servicePrefixForName(this.entries, rawName);
    return prefix ? this.entries.get(prefix) : undefined;
  }

  private shouldProbeIdleHttpEntry(entry: Entry): boolean {
    if (this.closed || !entry.info.enabled || (entry.kind !== "http" && entry.kind !== "sse") || !(entry.guard instanceof HubHttpGuard)) {
      return false;
    }
    if (this.needsAuth(entry)) return false;
    if (this.reconnecting.has(entry.info.id)) return true;
    if (entry.guard.inFlight > 0) return false;
    if (!entry.guard.running) {
      const connStatus = this.connections().find((c) => c.id === entry.info.id)?.status;
      return connStatus === "authorized_idle";
    }
    if (entry.lastCheckedAt) {
      const checkedMs = Date.parse(entry.lastCheckedAt);
      if (Number.isFinite(checkedMs) && Date.now() - checkedMs > McpHub.IDLE_RECONNECT_MS) {
        return true;
      }
    }
    return false;
  }

  private async ensureHttpReadyForCall(entry: Entry, force = false): Promise<boolean> {
    if (this.closed || !entry.info.enabled || (entry.kind !== "http" && entry.kind !== "sse") || !(entry.guard instanceof HubHttpGuard)) {
      return false;
    }
    if (!force && !this.shouldProbeIdleHttpEntry(entry)) return false;
    const id = entry.info.id;
    let task = this.reconnecting.get(id);
    if (!task) {
      task = (async () => {
        const guard = entry.guard;
        if (!(guard instanceof HubHttpGuard)) return false;
        if (guard.inFlight > 0) return false;
        guard.reconnect();
        try {
          await probeMcpService(this.rpcHost, id);
        } catch {
          return false;
        }
        return Boolean(entry.guard?.running && !entry.lastError && !this.needsAuth(entry));
      })().finally(() => {
        if (this.reconnecting.get(id) === task) this.reconnecting.delete(id);
      });
      this.reconnecting.set(id, task);
    }
    return task;
  }

  async rpc(body: Row, caller?: SynHubCallerIdentity): Promise<Row> {
    this.syncUnifiedMcpConnectionsIfChanged();
    const entry = this.resolveCallToolEntry(body, false);
    if (entry && this.shouldProbeIdleHttpEntry(entry)) {
      await this.ensureHttpReadyForCall(entry, false);
    }
    return executeMcpRpc(this.rpcHost, body, caller);
  }

  async rpcHub(body: Row, caller?: SynHubCallerIdentity): Promise<Row> {
    this.syncUnifiedMcpConnectionsIfChanged();
    const entry = this.resolveCallToolEntry(body, true);
    if (entry && this.shouldProbeIdleHttpEntry(entry)) {
      await this.ensureHttpReadyForCall(entry, false);
    }
    return executeMcpHubRpc(this.rpcHost, body, caller);
  }
}
